/**
 * Fællesbandet — checked-in meta JSON.
 *
 * `members` er kun startlisten til `scripts/bootstrap-band.mjs`. Hvem der
 * må logge ind, står i `memberUids` på `chord_bands/faellesbandet` i
 * Firestore; nye medlemmer inviteres fra appen (`inviteBandMember`).
 */
export const BAND = {
	id: 'faellesbandet',
	name: 'Fællesbandet',
	tagline: 'Syng-med koncerter med publikumsdeltagelse',
	members: [
		{
			email: 'simmoe@gmail.com',
			displayName: 'Simo',
			role: 'owner' as const
		},
		{
			email: 'blinkboks@gmail.com',
			displayName: 'Blinkboks',
			role: 'member' as const
		},
		{
			email: 'gunilla.mandsfelt@gmail.com',
			displayName: 'Gunilla Mandsfelt',
			role: 'member' as const
		},
		{
			email: 'mikkelgerken@hotmail.com',
			displayName: 'Mikkel Gerken',
			role: 'member' as const
		},
		{
			email: 'jeppelajer@gmail.com',
			displayName: 'Jeppe Lajer',
			role: 'member' as const
		}
	]
} as const;

export type BandMember = (typeof BAND.members)[number];

export function isBandMemberEmail(email: string | null | undefined): boolean {
	if (!email) return false;
	return BAND.members.some((m) => m.email.toLowerCase() === email.toLowerCase());
}

export function getBandMember(email: string | null | undefined): BandMember | undefined {
	if (!email) return undefined;
	return BAND.members.find((m) => m.email.toLowerCase() === email.toLowerCase());
}
