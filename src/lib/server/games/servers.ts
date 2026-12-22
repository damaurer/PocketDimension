import type Docker from 'dockerode';
import type { ContainerInfo } from 'dockerode';
import type {
	GameRepository,
	GameServerRecord
} from '#lib/server/database/repository/game.repository.ts';
import { isNotModified, type ContainerClient } from '#lib/server/docker/api/container.client.ts';
import type { GameServerView, GameTemplate, Protocol, TemplatePort } from '#lib/games/types.ts';
import { allocatePortOffset, portKey } from '#lib/server/games/validation.ts';
import { config } from '#lib/server/config.ts';

export const SERVER_LABEL = 'pocketdimension.server';
const OWNER_LABEL = 'pocketdimension.owner';
const TEMPLATE_LABEL = 'pocketdimension.template';
/** The ports the container was created with; the game's ports may be edited later. */
const PORTS_LABEL = 'pocketdimension.ports';

type ServerPort = GameServerView['ports'][number];

/** Reads the ports noted on a container; undefined for containers created before the label existed. */
export function portsFromLabels(
	labels: Record<string, string> | undefined
): ServerPort[] | undefined {
	try {
		const ports: unknown = JSON.parse(labels?.[PORTS_LABEL] ?? '');
		if (!Array.isArray(ports)) return undefined;
		return ports.map((port: ServerPort) => {
			if (!Number.isInteger(port.host) || !['tcp', 'udp'].includes(port.protocol)) {
				throw new Error('invalid port');
			}
			return {
				host: port.host,
				protocol: port.protocol,
				label: typeof port.label === 'string' ? port.label : undefined
			};
		});
	} catch {
		return undefined;
	}
}

const hostPorts = (ports: TemplatePort[], offset: number): ServerPort[] =>
	ports.map((p) => ({ host: p.container + offset, protocol: p.protocol, label: p.label }));

export class ServerLimitError extends Error {}
export class NoFreePortsError extends Error {}

export type ServerAction = 'start' | 'stop' | 'restart';

const volumeName = (serverId: number, index: number) =>
	`pocketdimension-server-${serverId}-${index}`;

/** Serializes async work, so two creates cannot pick the same ports. */
class Lock {
	private tail: Promise<unknown> = Promise.resolve();
	run<T>(work: () => Promise<T>): Promise<T> {
		const result = this.tail.then(work, work);
		this.tail = result.catch(() => undefined);
		return result;
	}
}

function shortError(e: unknown): string {
	const message = (e as { json?: { message?: string } })?.json?.message ?? (e as Error)?.message;
	return String(message ?? e).slice(0, 300);
}

export class ServerManager {
	private lock = new Lock();
	private provisioning = new Set<number>();

	constructor(
		private games: GameRepository,
		private docker: Docker,
		private containers: ContainerClient
	) {}

	/**
	 * Host ports taken by any container on the host, running or not, and by every
	 * server of this app, including servers still being created. Docker lists the
	 * ports of running containers only, so stopped ones are inspected.
	 */
	private async usedHostPorts(): Promise<Set<string>> {
		const used = new Set<string>();
		const all = await this.docker.listContainers({ all: true });
		for (const container of all) {
			for (const port of container.Ports) {
				if (port.PublicPort) used.add(portKey(port.PublicPort, port.Type as Protocol));
			}
			if (container.State === 'running') continue;
			const info = await this.docker
				.getContainer(container.Id)
				.inspect()
				.catch(() => undefined);
			for (const [key, bindings] of Object.entries(info?.HostConfig?.PortBindings ?? {})) {
				const protocol = (key.split('/')[1] ?? 'tcp') as Protocol;
				for (const binding of (bindings as { HostPort?: string }[] | null) ?? []) {
					const port = Number(binding.HostPort);
					if (port > 0) used.add(portKey(port, protocol));
				}
			}
		}
		for (const server of await this.games.listServers()) {
			const template = await this.games.findTemplateById(server.templateId);
			for (const port of template?.ports ?? []) {
				used.add(portKey(port.container + server.portOffset, port.protocol));
			}
		}
		return used;
	}

	async create(
		owner: { id: number; isAdmin: boolean },
		template: GameTemplate,
		name: string,
		env: Record<string, string>
	): Promise<number> {
		const id = await this.lock.run(async () => {
			if (
				!owner.isAdmin &&
				(await this.games.countServers(owner.id)) >= config.games.maxServersPerUser
			) {
				throw new ServerLimitError(
					`You can have at most ${config.games.maxServersPerUser} servers. Delete one first.`
				);
			}

			const offset = allocatePortOffset(
				template.ports,
				await this.usedHostPorts(),
				config.games.portOffsetStep
			);
			if (offset === undefined) throw new NoFreePortsError('No free ports left on this host.');

			return this.games.createServer({
				name,
				ownerId: owner.id,
				templateId: template.id,
				portOffset: offset,
				env
			});
		});

		void this.provision(id);
		return id;
	}

	/** Pulls the image, creates and starts the container. Safe to call again after a failure. */
	async provision(id: number): Promise<void> {
		if (this.provisioning.has(id)) return;
		this.provisioning.add(id);
		try {
			const server = await this.games.findServer(id);
			const template = server && (await this.games.findTemplateById(server.templateId));
			if (!server || !template) return;

			if (server.containerId && !(await this.containerExists(server.containerId))) {
				server.containerId = null;
			}

			if (!server.containerId) {
				// The app may have stopped after creating the container, before saving its id.
				const orphan = await this.findContainerOf(id);
				if (orphan) {
					await this.games.setServerContainer(id, orphan);
					server.containerId = orphan;
				}
			}

			if (!server.containerId) {
				await this.games.setServerStatus(id, 'pulling');
				await this.pullOrUseLocal(template.image);

				// The server may have been deleted while the image was downloading.
				if (!(await this.games.findServer(id))) return;

				await this.games.setServerStatus(id, 'creating');
				const container = await this.containers.createContainer(
					this.containerOptions(server, template)
				);
				if (!(await this.games.findServer(id))) {
					await this.removeDockerResources(id, container.id, template.volumes.length);
					return;
				}
				await this.games.setServerContainer(id, container.id);
			}

			const fresh = (await this.games.findServer(id))!;
			const info = await this.docker.getContainer(fresh.containerId!).inspect();
			if (!info.State.Running) {
				await this.docker.getContainer(fresh.containerId!).start();
			}
			await this.games.setServerStatus(id, 'ready');
		} catch (e) {
			console.error(`Provisioning server ${id} failed:`, e);
			await this.games.setServerStatus(id, 'error', shortError(e)).catch(() => undefined);
		} finally {
			this.provisioning.delete(id);
		}
	}

	/** Restarts provisioning that was cut short by an app restart. */
	async resumeInterrupted(): Promise<void> {
		const pending = await this.games.listServersWithStatus(['pending', 'pulling', 'creating']);
		for (const server of pending) void this.provision(server.id);
	}

	private async containerExists(id: string): Promise<boolean> {
		try {
			await this.docker.getContainer(id).inspect();
			return true;
		} catch (e) {
			if ((e as { statusCode?: number })?.statusCode === 404) return false;
			throw e;
		}
	}

	/** The container labelled as this server's, whatever the database knows about it. */
	private async findContainerOf(serverId: number): Promise<string | undefined> {
		const containers = await this.docker.listContainers({
			all: true,
			filters: { label: [`${SERVER_LABEL}=${serverId}`] }
		});
		return containers.find((c) => c.Labels?.[SERVER_LABEL] === String(serverId))?.Id;
	}

	/** Pulls the newest image; falls back to a local copy when the registry is unreachable or rate limited. */
	private async pullOrUseLocal(image: string): Promise<void> {
		try {
			await this.pull(image);
		} catch (e) {
			const local = await this.docker
				.getImage(image)
				.inspect()
				.catch(() => undefined);
			if (!local) throw e;
			console.warn(`Pulling ${image} failed, using the local image:`, shortError(e));
		}
	}

	private pull(image: string): Promise<void> {
		return new Promise((resolve, reject) => {
			this.docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
				if (err) return reject(err);
				this.docker.modem.followProgress(stream, (error: Error | null) =>
					error ? reject(error) : resolve()
				);
			});
		});
	}

	private containerOptions(server: GameServerRecord, template: GameTemplate) {
		const exposed: Record<string, object> = {};
		const bindings: Record<string, { HostIp?: string; HostPort: string }[]> = {};
		for (const port of template.ports) {
			const key = portKey(port.container, port.protocol);
			exposed[key] = {};
			bindings[key] = [
				{
					...(config.games.portBindIp ? { HostIp: config.games.portBindIp } : {}),
					HostPort: String(port.container + server.portOffset)
				}
			];
		}

		return {
			name: `pocketdimension-${template.slug}-${server.id}`,
			Image: template.image,
			Env: Object.entries(server.env).map(([key, value]) => `${key}=${value}`),
			ExposedPorts: exposed,
			Labels: {
				[SERVER_LABEL]: String(server.id),
				[OWNER_LABEL]: String(server.ownerId),
				[TEMPLATE_LABEL]: template.slug,
				[PORTS_LABEL]: JSON.stringify(hostPorts(template.ports, server.portOffset))
			},
			HostConfig: {
				PortBindings: bindings,
				Mounts: template.volumes.map((volume, index) => ({
					Type: 'volume' as const,
					Source: volumeName(server.id, index),
					Target: volume.container
				})),
				RestartPolicy: { Name: 'unless-stopped' },
				...(template.memoryMb && config.games.enforceMemoryLimits
					? { Memory: template.memoryMb * 1024 * 1024 }
					: {}),
				SecurityOpt: ['no-new-privileges:true'],
				// Raw sockets would allow spoofing other hosts in the network; no game needs them.
				CapDrop: ['NET_RAW', 'MKNOD', 'AUDIT_WRITE'],
				PidsLimit: 2048,
				LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } }
			}
		};
	}

	async action(server: GameServerRecord, action: ServerAction): Promise<void> {
		if (!server.containerId) throw new Error('The server is not ready yet.');
		const container = this.docker.getContainer(server.containerId);
		try {
			if (action === 'start') await container.start();
			if (action === 'stop') await container.stop({ t: 30 });
			if (action === 'restart') await container.restart({ t: 30 });
		} catch (e) {
			// Already running or already stopped, e.g. after a double click or a stale page.
			if (!isNotModified(e)) throw e;
		}
	}

	/** Removes the container and the server's data volumes. */
	async remove(server: GameServerRecord): Promise<void> {
		const template = await this.games.findTemplateById(server.templateId);
		// Also finds a container whose id never reached the database.
		const containerId = server.containerId ?? (await this.findContainerOf(server.id)) ?? null;
		await this.removeDockerResources(server.id, containerId, template?.volumes.length ?? 0);
		await this.games.deleteServer(server.id);
	}

	private async removeDockerResources(
		serverId: number,
		containerId: string | null,
		volumeCount: number
	): Promise<void> {
		const ignoreMissing = (e: { statusCode?: number }) => {
			if (e?.statusCode !== 404) throw e;
		};
		if (containerId) {
			// `v` also removes volumes the image declares but the game does not list.
			await this.docker
				.getContainer(containerId)
				.remove({ force: true, v: true })
				.catch(ignoreMissing);
		}

		const names = new Set<string>();
		for (let index = 0; index < volumeCount; index++) names.add(volumeName(serverId, index));
		// The game may have had more volumes when the server was created.
		const own = new RegExp(`^${volumeName(serverId, 0).slice(0, -1)}\\d+$`);
		const listed = await this.docker
			.listVolumes({ filters: { name: [volumeName(serverId, 0).slice(0, -1)] } })
			.catch(() => undefined);
		for (const volume of listed?.Volumes ?? []) {
			if (own.test(volume.Name)) names.add(volume.Name);
		}
		for (const name of names) {
			await this.docker.getVolume(name).remove().catch(ignoreMissing);
		}
	}

	/** Combines database rows with live Docker state. */
	async views(servers: GameServerRecord[]): Promise<GameServerView[]> {
		const byServer = new Map<number, ContainerInfo>();
		// Fails when Docker is unreachable, instead of showing every container as gone.
		const containers = await this.docker.listContainers({
			all: true,
			filters: { label: [SERVER_LABEL] }
		});
		for (const container of containers) {
			byServer.set(Number(container.Labels[SERVER_LABEL]), container);
		}

		const views: GameServerView[] = [];
		for (const server of servers) {
			const template = await this.games.findTemplateById(server.templateId);
			const container = byServer.get(server.id);
			// The container keeps the ports it was created with when the game is edited later.
			const ports =
				portsFromLabels(container?.Labels) ??
				(template?.ports ?? []).map((p) => {
					const published = container?.Ports.find(
						(cp) => cp.PrivatePort === p.container && cp.Type === p.protocol && cp.PublicPort
					);
					return {
						host: published?.PublicPort ?? p.container + server.portOffset,
						protocol: p.protocol,
						label: p.label
					};
				});
			views.push({
				id: server.id,
				name: server.name,
				ownerId: server.ownerId,
				ownerName: server.ownerName,
				template: {
					id: server.templateId,
					slug: template?.slug ?? '',
					name: template?.name ?? '?',
					thumbnailUrl: template?.thumbnailUrl ?? null
				},
				status:
					server.containerId && !container && server.status === 'ready' ? 'error' : server.status,
				statusMessage:
					server.containerId && !container && server.status === 'ready'
						? 'The container no longer exists.'
						: server.statusMessage,
				state: container?.State ?? null,
				ports,
				createdAt: server.createdAt
			});
		}
		return views;
	}
}
