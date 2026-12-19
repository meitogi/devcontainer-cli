// The general level's switch and its .env consequence.
//
// `CLAUDE_GENERAL=classic|ro|rw` is the one key a user writes. docker-compose
// cannot branch on a value, so the two mounts (the general level and the auto
// memory) read derived variables instead, kept in step here on every
// `devc initialize` — the same arrangement as the firewall mode and its proxy
// variables (lib/firewall.ts):
//
//   classic  nothing derived — the compose file's defaults mount an empty tmpfs
//            on both points and use neither volume, so Docker creates none:
//            a project coming from 1.17 gets nothing new. The default, and
//            what `off`, an absent key and an unknown value all read as.
//   ro       CLAUDE_GENERAL_MOUNT=volume                                 the shared volume, read-only
//   rw       CLAUDE_GENERAL_MOUNT=volume CLAUDE_GENERAL_READ_ONLY=false  the shared volume, writable
//
// ro and rw also write CLAUDE_GENERAL_MODE=ro|rw, read by the short form
// (`claude-general:/opt/claude-general:${CLAUDE_GENERAL_MODE:-ro}`) of compose
// files written before classic existed. Every run withdraws the private
// stand-in volume the old `off` mounted (CLAUDE_GENERAL_VOLUME=
// claude-general-off-<project>; a name the user chose stays). A file that
// holds none of these keys is never written.

import { readEnvFile, setEnvVar, unsetEnvVar } from './env-file.js'
import type { Logger } from './logger.js'

export type GeneralSwitch = 'classic' | 'ro' | 'rw'

export const GENERAL_KEY = 'CLAUDE_GENERAL'
export const GENERAL_MOUNT_KEY = 'CLAUDE_GENERAL_MOUNT'
export const GENERAL_READ_ONLY_KEY = 'CLAUDE_GENERAL_READ_ONLY'
export const GENERAL_VOLUME_KEY = 'CLAUDE_GENERAL_VOLUME'
/** The short-form mount mode, for compose files written before classic. */
export const GENERAL_MODE_KEY = 'CLAUDE_GENERAL_MODE'

/** The private stand-in an earlier draft mounted for `off` — withdrawn on sight. */
export function generalOffVolume(projectId: string): string {
	return `claude-general-off-${projectId}`
}

export type GeneralParse = { value: GeneralSwitch } | { invalid: string }

/** Absent, empty, `classic` and `off` are classic ; anything but ro / rw is invalid (read as classic). */
export function parseGeneralSwitch(raw: string | undefined): GeneralParse {
	const word = (raw ?? '').trim().toLowerCase()
	if (word === 'rw' || word === 'ro') return { value: word }
	if (word === '' || word === 'classic' || word === 'off') return { value: 'classic' }
	return { invalid: raw ?? '' }
}

/**
 * Align the derived variables with CLAUDE_GENERAL. Returns the warning to
 * show, or null. Reads the FILE only: the key is a per-project decision, and
 * an ambient variable must not widen a mount.
 */
export function syncGeneralEnv(envFile: string, projectId: string, dryRun: boolean, logger: Logger): string | null {
	const env = readEnvFile(envFile)
	const parsed = parseGeneralSwitch(env[GENERAL_KEY])
	const value: GeneralSwitch = 'value' in parsed ? parsed.value : 'classic'
	if (!dryRun) {
		const set = (key: string, want: string | null): void => {
			if (want !== null) {
				if (env[key] !== want) setEnvVar(envFile, key, want)
			} else if (key in env) unsetEnvVar(envFile, key)
		}
		set(GENERAL_MOUNT_KEY, value === 'classic' ? null : 'volume')
		set(GENERAL_READ_ONLY_KEY, value === 'rw' ? 'false' : null)
		set(GENERAL_MODE_KEY, value === 'classic' ? null : value)
		if (env[GENERAL_VOLUME_KEY] === generalOffVolume(projectId)) unsetEnvVar(envFile, GENERAL_VOLUME_KEY)
	}
	logger.trace({ kind: 'decide', name: 'generalEnv', value, why: `${GENERAL_KEY}=${env[GENERAL_KEY] ?? ''}` })
	return 'invalid' in parsed
		? `${GENERAL_KEY}=${parsed.invalid} is not classic, ro or rw - read as classic (the general level is not mounted).`
		: null
}
