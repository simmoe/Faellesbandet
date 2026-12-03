import { getFirebaseAuth, functionUrl } from './client';

/**
 * Hent optagelsens bytes via funktionen, så Storage-CORS ikke blokerer
 * overdub. Funktionen streamer filen, så der er ingen størrelsesgrænse
 * ud over uploadens.
 */
export async function recordingAudioBytes(path: string): Promise<ArrayBuffer> {
	if (!path) throw new Error('Optagelsen mangler en fil.');
	const user = getFirebaseAuth().currentUser;
	if (!user) throw new Error('Du skal være logget ind.');
	const token = await user.getIdToken();
	const response = await fetch(`${functionUrl('recordingAudio')}?path=${encodeURIComponent(path)}`, {
		headers: { Authorization: `Bearer ${token}` }
	});
	if (!response.ok) {
		const reason = await response.text().catch(() => '');
		throw new Error(reason || 'Kunne ikke hente optagelsen.');
	}
	return response.arrayBuffer();
}
