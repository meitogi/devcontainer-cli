// Docker orchestration: volume/image helpers and the rebuild-vs-reopen probe.
// The base image is not built here — compose pulls the published
// ghcr.io/meitogi/devcontainer-sandbox tag, and bumping that tag is what an
// upgrade means.

import { join } from 'node:path'
import type { Logger } from './logger.js'
import type { HostKind } from './platform.js'
import { toHostPath } from './platform.js'
import { hasCommand, runCapture } from './proc.js'

/**
 * Fallback Claude Code version when `.env` does not pin one.
 *
 * Lives here rather than in the command so there is one place to change when
 * the pin moves. The published matrix is owned by the devcontainer-sandbox repo
 * (`cc-versions.json`, tag scheme `<base-version>-cc<cc-version>`); this
 * fallback must name a version that repo publishes.
 */
export const DEFAULT_CLAUDE_CODE_VERSION = '2.1.322'

/** Base-image version the scaffold pins; bumps with the base repo's releases. */
export const DEFAULT_BASE_VERSION = '1.17.4'

/**
 * The Claude Code versions the base repo published an image for when this CLI
 * was cut — its `cc-versions.json`. Only the offline answer: `devc init` reads
 * the live lines off ghcr.io, so a new pair upstream needs no CLI release.
 */
export const PUBLISHED_CLAUDE_CODE_VERSIONS: readonly string[] = ['2.1.310', '2.1.322']

export const BASE_IMAGE_REPOSITORY = 'ghcr.io/meitogi/devcontainer-sandbox'

/** `ghcr.io/meitogi/devcontainer-sandbox:<base>-cc<cc>` — the tag scheme. */
export function baseImageRef(claudeCodeVersion: string, baseVersion = DEFAULT_BASE_VERSION): string {
	return `${BASE_IMAGE_REPOSITORY}:${baseVersion}-cc${claudeCodeVersion}`
}

export function hasDocker(): boolean {
	return hasCommand('docker')
}

export function volumeCreate(name: string): void {
	// `|| true` in bash — an existing volume is the normal case, not an error.
	runCapture(['docker', 'volume', 'create', name])
}

export function imageExists(tag: string): boolean {
	return runCapture(['docker', 'image', 'inspect', tag]) !== null
}

export interface RebuildSignals {
	/** True when no container matches this workspace — rebuild or first-time. */
	requested: boolean
	/**
	 * The container that matched this workspace, or null when none did.
	 *
	 * Carried rather than re-derived: the probe below already pays for the
	 * `docker ps`, and the only thing that can say which base version is
	 * *running* is a label read off that exact container.
	 */
	containerId: string | null
}

export interface DetectContext {
	hostKind: HostKind
	projectDir: string
	devcontainerDir: string
	logger: Logger
}

/** The `docker ps --filter` arguments that pick this workspace's devcontainer. */
export function devcontainerFilters(context: Pick<DetectContext, 'hostKind' | 'projectDir' | 'devcontainerDir'>): string[] {
	// VS Code writes these labels in host-native format (C:\… on Windows).
	// The POSIX form held here never matches on WSL / Git Bash, so translate.
	const localFolder = toHostPath(context.hostKind, context.projectDir)
	const configFile = toHostPath(context.hostKind, join(context.devcontainerDir, 'devcontainer.json'))
	// The compose-project filter excludes manually-run zombies: a bare
	// `docker run` carrying the devcontainer labels but no compose orchestration.
	return [
		'--filter',
		`label=devcontainer.local_folder=${localFolder}`,
		'--filter',
		`label=devcontainer.config_file=${configFile}`,
		'--filter',
		'label=com.docker.compose.project',
	]
}

/**
 * Distinguish "Rebuild Container" from "Reopen in Container" from first-time.
 *
 * Ports the container-presence half of `detect_no_cache_request`
 * (initialize.sh:329-395), whose reasoning is worth restating because it is
 * counter-intuitive:
 *
 * VS Code passes **no** distinguishing flag. Rebuild and Reopen both invoke
 * `devContainersSpecCLI.js up` with identical arguments; the rebuild semantic
 * is that VS Code stops and removes the container *before* calling `up`. So the
 * container itself is the signal, not the command line. `-a` is mandatory:
 * Reopen stops the container before `initializeCommand` runs, so without it the
 * probe misses an existing container and falsely reports a rebuild.
 *
 * The probe's outcome is informational now that no local build hangs off it —
 * it feeds the log line that tells a human (and rebuild-debug traces) which of
 * the three states VS Code is in.
 */
export function detectRebuildSignals(context: DetectContext): RebuildSignals {
	const { logger } = context

	if (!hasDocker()) return { requested: false, containerId: null }

	const output = runCapture(['docker', 'ps', '-a', '--format', '{{.ID}} {{.State}}', ...devcontainerFilters(context)])
	const containerId = firstSurvivingContainer(output ?? '')

	if (containerId.length === 0) {
		logger.rawToLogOnly('  ↳ No matching devcontainer for this workspace — rebuild or first-time')
		logger.trace({ kind: 'decide', name: 'BUILD_BASE_REQUESTED', value: '1', why: 'no container matched labels' })
		return { requested: true, containerId: null }
	}
	logger.rawToLogOnly(`  ↳ Devcontainer present (${containerId}, any state) — reopen, no base rebuild`)
	logger.trace({ kind: 'decide', name: 'BUILD_BASE_REQUESTED', value: '0', why: `container ${containerId} present` })
	return { requested: false, containerId }
}

/**
 * The first container of a `docker ps --format '{{.ID}} {{.State}}'` listing
 * that will still exist once VS Code is done with it, or '' when none will.
 *
 * A container in `removing` state is a Rebuild in flight, not one to reopen.
 * VS Code's own `docker rm -f` gives up after about six seconds while Docker
 * keeps tearing the container down, and the Retry runs initializeCommand
 * while it is still listed: counted as present, it made a rebuild read as a
 * reopen and ask whether to rebuild.
 */
export function firstSurvivingContainer(listing: string): string {
	for (const line of listing.split('\n')) {
		const [id, state] = line.trim().split(' ')
		if (id !== undefined && id.length > 0 && state !== 'removing') return id
	}
	return ''
}

/** The label the base image bakes in at its last layer. */
export const BASE_VERSION_LABEL = 'org.stitchu.base.version'

/**
 * The base version baked into the image a container was created from.
 *
 * Null when nothing can be said, which is two cases that must not be told
 * apart by the caller: docker absent or the daemon silent (`runCapture` returns
 * null), and an image from before the label existed — that one exits 0 with an
 * empty line, because a Go template indexing a missing key yields the zero
 * value. Verified against this host's daemon: `Config.Labels` null prints
 * nothing and succeeds. Either way the caller must stay quiet rather than
 * report a drift it cannot see.
 *
 * Read from the container and not the image: a project Dockerfile extends the
 * base (`FROM ${BASE_IMAGE}`) and declares no label of its own, so the base's
 * labels are inherited — confirmed on a real compose-built container, which
 * answers the base version alongside its own compose labels.
 */
export function readContainerBaseVersion(containerId: string): string | null {
	const captured = runCapture([
		'docker',
		'inspect',
		'--format',
		`{{index .Config.Labels "${BASE_VERSION_LABEL}"}}`,
		containerId,
	])
	if (captured === null) return null
	const version = captured.trim()
	return version.length === 0 ? null : version
}

/** What a container is called and what outlives it — the facts a delete prompt must name. */
export interface ContainerSurvey {
	/** Compose's name for it, without Docker's leading slash. */
	name: string
	/** Mount points whose data is outside the container, so `rm` without `-v` keeps it. */
	kept: { destination: string; source: string; type: 'bind' | 'volume' }[]
}

/**
 * Name and surviving mounts of a container, or null when Docker will not say.
 *
 * Only bind mounts and named volumes are listed: those are what `docker rm`
 * without `-v` leaves in place. An anonymous volume survives too, but nothing
 * reattaches it to the next container, so to the user it is lost.
 */
export function surveyContainer(containerId: string): ContainerSurvey | null {
	const captured = runCapture(['docker', 'inspect', '--format', '{{.Name}} {{json .Mounts}}', containerId])
	if (captured === null) return null
	// Split at the first space: Docker names are [a-zA-Z0-9_.-] only.
	const space = captured.indexOf(' ')
	if (space === -1) return null
	let mounts: unknown
	try {
		mounts = JSON.parse(captured.slice(space + 1))
	} catch {
		return null
	}
	const kept: ContainerSurvey['kept'] = []
	if (Array.isArray(mounts)) {
		for (const mount of mounts as { Type?: string; Name?: string; Source?: string; Destination?: string }[]) {
			const { Type: type, Name: name, Destination: destination } = mount
			if (destination === undefined) continue
			if (type === 'bind') kept.push({ destination, source: mount.Source ?? '', type: 'bind' })
			// A named volume has a name that is not a 64-hex anonymous id.
			else if (type === 'volume' && name !== undefined && !/^[0-9a-f]{64}$/.test(name))
				kept.push({ destination, source: name, type: 'volume' })
		}
	}
	return { name: captured.slice(0, space).trim().replace(/^\//, ''), kept }
}

/**
 * `docker rm -f` on one container, never with `-v`: named volumes hold the
 * Claude sessions and credentials and must outlive it. Synchronous, so it waits
 * as long as Docker takes — VS Code's own removal gives up after about six
 * seconds on a large writable layer. Returns the seconds it took, or null.
 */
export function removeContainer(containerId: string): number | null {
	const startedAt = Date.now()
	if (runCapture(['docker', 'rm', '-f', containerId]) === null) return null
	return (Date.now() - startedAt) / 1000
}

/**
 * `claude-devcontainer-base:<cc-version>-<project-id>` — the legacy local tag.
 *
 * Still traced so a host that has not switched onto the published image can be
 * diagnosed; the dogfood's escape hatch (`BASE_IMAGE` in `.env`) names it.
 */
export function baseImageTag(version: string, projectId: string): string {
	return `claude-devcontainer-base:${version}-${projectId}`
}

/**
 * Volume names that hold Claude credentials.
 *
 * `claude-creds-*` is what `devc initialize` creates (per project) and what
 * the design calls the shared one; `claude-credentials-*` is the default
 * install.sh offered for years, so hosts carrying it must still see it.
 */
export const CREDS_VOLUME_PATTERN = /^claude-(creds|credentials)-/

export interface CredsVolume {
	name: string
	/** Compose projects (with the `-claude-code` suffix stripped) whose containers mount it. */
	projects: string[]
}

/**
 * Every credentials volume on this host, most shared first.
 *
 * Returns null when docker is absent or the daemon does not answer, so the
 * caller can say so instead of presenting an empty list as "none exist".
 * Per-volume `docker ps -a --filter volume=` is the cheapest way to learn who
 * uses a volume: an external volume carries no compose labels of its own.
 */
export function discoverCredsVolumes(): CredsVolume[] | null {
	if (!hasDocker()) return null
	const listed = runCapture(['docker', 'volume', 'ls', '--format', '{{.Name}}'])
	if (listed === null) return null
	const names = listed
		.split('\n')
		.map((line) => line.trim())
		.filter((name) => CREDS_VOLUME_PATTERN.test(name))
	return rankCredsVolumes(
		names.map((name) => {
			const users = runCapture([
				'docker',
				'ps',
				'-a',
				'--filter',
				`volume=${name}`,
				'--format',
				'{{.Label "com.docker.compose.project"}}',
			])
			return { name, projects: (users ?? '').split('\n') }
		}),
	)
}

/** The pure half: dedupe project names, strip the compose suffix, sort by reach. */
export function rankCredsVolumes(rows: readonly { name: string; projects: readonly string[] }[]): CredsVolume[] {
	const ranked: CredsVolume[] = rows.map((row) => {
		const projects: string[] = []
		for (const raw of row.projects) {
			const project = raw.trim().replace(/-claude-code$/, '')
			if (project.length > 0 && !projects.includes(project)) projects.push(project)
		}
		projects.sort()
		return { name: row.name, projects }
	})
	ranked.sort((a, b) => b.projects.length - a.projects.length || a.name.localeCompare(b.name))
	return ranked
}
