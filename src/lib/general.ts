// The general level's switch and its .env consequence.
//
// `CLAUDE_GENERAL=rw|ro|off` is the one key a user writes. docker-compose
// cannot branch on a value, so the mount reads two derived variables instead,
// kept in step here on every `devc initialize` — the same arrangement as the
// firewall mode and its proxy variables (lib/firewall.ts):
//
//   rw   CLAUDE_GENERAL_MODE=rw   the shared volume, writable
//   ro   CLAUDE_GENERAL_MODE=ro   the shared volume, read-only
//   off  CLAUDE_GENERAL_MODE=ro   CLAUDE_GENERAL_VOLUME=claude-general-off-<project>
//        — a private, empty volume in place of the shared one: nothing shared
//        is reachable from the container at all.
//
// A value that is none of the three is treated as `off`: the mistake costs a
// missing general level, never a writable one. With the key absent nothing is
// written, and the template's own defaults apply (read-only, shared).

import { readEnvFile, setEnvVar, unsetEnvVar } from './env-file.js'
import type { Logger } from './logger.js'

export type GeneralSwitch = 'rw' | 'ro' | 'off'

export const GENERAL_KEY = 'CLAUDE_GENERAL'
export const GENERAL_MODE_KEY = 'CLAUDE_GENERAL_MODE'
export const GENERAL_VOLUME_KEY = 'CLAUDE_GENERAL_VOLUME'

/** The private stand-in mounted when a project switches the general level off. */
export function generalOffVolume(projectId: string): string {
	return `claude-general-off-${projectId}`
}

export type GeneralParse = { value: GeneralSwitch } | { invalid: string } | null

export function parseGeneralSwitch(raw: string | undefined): GeneralParse {
	if (raw === undefined) return null
	const word = raw.trim().toLowerCase()
	if (word === 'rw' || word === 'ro' || word === 'off') return { value: word }
	return { invalid: raw }
}

/**
 * Align CLAUDE_GENERAL_MODE / CLAUDE_GENERAL_VOLUME with CLAUDE_GENERAL.
 * Returns the warning to show, or null. Reads the FILE only: the key is a
 * per-project decision, and an ambient variable must not widen a mount.
 */
export function syncGeneralEnv(envFile: string, projectId: string, dryRun: boolean, logger: Logger): string | null {
	const env = readEnvFile(envFile)
	const parsed = parseGeneralSwitch(env[GENERAL_KEY])
	if (parsed === null) {
		logger.trace({ kind: 'decide', name: 'generalEnv', value: 'untouched', why: `${GENERAL_KEY} absent` })
		return null
	}
	const offVolume = generalOffVolume(projectId)
	const value: GeneralSwitch = 'value' in parsed ? parsed.value : 'off'
	if (!dryRun) {
		setEnvVar(envFile, GENERAL_MODE_KEY, value === 'rw' ? 'rw' : 'ro')
		if (value === 'off') setEnvVar(envFile, GENERAL_VOLUME_KEY, offVolume)
		// Only our own stand-in is removed: a volume name the user chose stays.
		else if (env[GENERAL_VOLUME_KEY] === offVolume) unsetEnvVar(envFile, GENERAL_VOLUME_KEY)
	}
	logger.trace({ kind: 'decide', name: 'generalEnv', value, why: `${GENERAL_KEY}=${env[GENERAL_KEY] ?? ''}` })
	return 'invalid' in parsed
		? `${GENERAL_KEY}=${parsed.invalid} is not rw, ro or off - treated as off (the general level is not mounted).`
		: null
}
