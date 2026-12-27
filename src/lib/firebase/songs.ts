/**
 * Firestore-helpers til Fællesbandets sangbog.
 *
 * Sange ligger i subcollection `chord_bands/{bandId}/songs/{songId}`.
 * Kategorier gemmes som string[] direkte på sangdokumentet — vi udleder
 * den unikke liste på klienten via `uniqueCategoriesFromSongs(...)`.
 */
import {
	addDoc,
	collection,
	deleteDoc,
	deleteField,
	doc,
	getDoc,
	onSnapshot,
	orderBy,
	query,
	setDoc,
	serverTimestamp,
	updateDoc,
	type Unsubscribe
} from 'firebase/firestore';
import { deleteObject, getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { getDb, getStorageBucket, COL } from './client';
import { BAND } from '$lib/data/band';
import type {
	CategoryColorMap,
	CategoryMetaMap,
	OriginalVideo,
	SongDoc,
	SongRecording
} from '$lib/types';
import { decodeHtmlEntities } from '$lib/chordFormatter';
import { migrateSong } from '$lib/migrate';
import type { Row } from '$lib/songParse';

function songsCol() {
	return collection(getDb(), COL.bands, BAND.id, COL.songs);
}

function songRef(id: string) {
	return doc(getDb(), COL.bands, BAND.id, COL.songs, id);
}

function settingsRef(id: string) {
	return doc(getDb(), COL.bands, BAND.id, 'settings', id);
}

/**
 * Renser et SongDoc for HTML-entities ved load og kører migration til
 * seneste skema (v4 — idempotent hvis allerede v4).
 */
function sanitizeSong(s: SongDoc): SongDoc {
	const cleaned: SongDoc = {
		...s,
		title: decodeHtmlEntities(s.title),
		artist: s.artist != null ? decodeHtmlEntities(s.artist) : s.artist,
		key: s.key != null ? decodeHtmlEntities(s.key) : s.key,
		rawInput: decodeHtmlEntities(s.rawInput ?? ''),
		rows: s.rows ? decodeRows(s.rows) : s.rows,
		categories: s.categories?.map((c) => decodeHtmlEntities(c)),
		youtubeLinks: s.youtubeLinks?.map((link) => ({
			...link,
			title: decodeHtmlEntities(link.title)
		})),
		recordings: s.recordings?.map((take) => ({
			...take,
			title: decodeHtmlEntities(take.title)
		}))
	};
	return migrateSong(cleaned);
}

function decodeRows(rows: Row[]): Row[] {
	return rows.map((r) => (r.kind === 'blank' ? r : { ...r, text: decodeHtmlEntities(r.text) }));
}

const songCache = new Map<string, SongDoc>();

function rememberSongs(songs: SongDoc[]) {
	for (const song of songs) songCache.set(song.id, song);
}

export function getCachedSong(id: string): SongDoc | null {
	return songCache.get(id) ?? null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('timeout')), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(err) => {
				clearTimeout(timer);
				reject(err);
			}
		);
	});
}

async function fetchSongDoc(id: string) {
	const snap = await getDoc(songRef(id));
	if (!snap.exists()) return null;
	const song = sanitizeSong({ id: snap.id, ...snap.data() } as SongDoc);
	songCache.set(song.id, song);
	return song;
}

export function subscribeSongs(
	cb: (songs: SongDoc[]) => void,
	onError?: (err: Error) => void
): Unsubscribe {
	const q = query(songsCol(), orderBy('title'));
	return onSnapshot(
		q,
		(snap) => {
			const songs = snap.docs.map((d) => sanitizeSong({ id: d.id, ...d.data() } as SongDoc));
			rememberSongs(songs);
			cb(songs);
		},
		(err) => onError?.(err)
	);
}

export async function getSong(id: string): Promise<SongDoc | null> {
	const cached = songCache.get(id);
	if (cached) return cached;
	try {
		return await withTimeout(fetchSongDoc(id), 4000);
	} catch {
		return await withTimeout(fetchSongDoc(id), 6000);
	}
}

/** Felter der kan sættes ved oprettelse — uden id/timestamps. */
export type NewSongInput = Omit<SongDoc, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>;

export async function createSong(input: NewSongInput, uid: string): Promise<string> {
	const ref = await addDoc(songsCol(), {
		...input,
		createdBy: uid,
		createdAt: serverTimestamp(),
		updatedAt: serverTimestamp()
	});
	return ref.id;
}

/** Patch-update — kun de felter der er sat overskrives, plus updatedAt. */
export async function updateSong(
	id: string,
	patch: Partial<Omit<SongDoc, 'id' | 'createdAt' | 'createdBy'>>,
	uid: string
): Promise<void> {
	await updateDoc(songRef(id), {
		...patch,
		updatedBy: uid,
		updatedAt: serverTimestamp()
	});
}

export async function deleteSong(
	id: string,
	chordChartPath?: string,
	recordingPaths: string[] = []
): Promise<void> {
	await deleteChordChart(chordChartPath).catch(() => undefined);
	await Promise.all(recordingPaths.map((path) => deleteSongRecordingFile(path).catch(() => undefined)));
	await deleteDoc(songRef(id));
}

export async function uploadChordChart(
	songId: string,
	file: File,
	uid: string
): Promise<{ imageUrl: string; imagePath: string }> {
	const ext = extensionForFile(file);
	const imagePath = `${COL.bands}/${BAND.id}/categoryImages/${uid}/chart-${slugForStorage(songId)}-${Date.now()}.${ext}`;
	const storageRef = ref(getStorageBucket(), imagePath);
	await uploadBytes(storageRef, file, {
		contentType: contentTypeForFile(file),
		customMetadata: { songId, kind: 'chordChart' }
	});
	const imageUrl = await getDownloadURL(storageRef);
	return { imageUrl, imagePath };
}

export async function saveSongChordChart(
	id: string,
	chart: { url: string; path: string } | null,
	uid: string
): Promise<void> {
	await updateDoc(songRef(id), {
		...(chart
			? { chordChartUrl: chart.url, chordChartPath: chart.path }
			: { chordChartUrl: deleteField(), chordChartPath: deleteField() }),
		updatedBy: uid,
		updatedAt: serverTimestamp()
	});
}

export async function deleteChordChart(imagePath: string | undefined): Promise<void> {
	if (!imagePath) return;
	await deleteObject(ref(getStorageBucket(), imagePath));
}

export function subscribeCategoryColors(
	cb: (colors: CategoryColorMap) => void,
	onError?: (err: Error) => void
): Unsubscribe {
	return onSnapshot(
		settingsRef('categoryColors'),
		(snap) => cb((snap.data()?.colors ?? {}) as CategoryColorMap),
		(err) => onError?.(err)
	);
}

export async function saveCategoryColors(colors: CategoryColorMap): Promise<void> {
	await setDoc(settingsRef('categoryColors'), { colors }, { merge: true });
}

export function subscribeCategoryMeta(
	cb: (meta: CategoryMetaMap) => void,
	onError?: (err: Error) => void
): Unsubscribe {
	return onSnapshot(
		settingsRef('categoryMeta'),
		(snap) => cb((snap.data()?.meta ?? {}) as CategoryMetaMap),
		(err) => onError?.(err)
	);
}

export async function saveCategoryMeta(meta: CategoryMetaMap): Promise<void> {
	await setDoc(settingsRef('categoryMeta'), { meta }, { merge: true });
}

export async function uploadCategoryImage(
	category: string,
	file: File,
	uid: string
): Promise<{ imageUrl: string; imagePath: string }> {
	const ext = extensionForFile(file);
	const imagePath = `${COL.bands}/${BAND.id}/categoryImages/${uid}/${slugForStorage(category)}-${Date.now()}.${ext}`;
	const storageRef = ref(getStorageBucket(), imagePath);
	await uploadBytes(storageRef, file, {
		contentType: file.type || `image/${ext}`,
		customMetadata: { category }
	});
	const imageUrl = await getDownloadURL(storageRef);
	return { imageUrl, imagePath };
}

export async function deleteCategoryImage(imagePath: string | undefined): Promise<void> {
	if (!imagePath) return;
	await deleteObject(ref(getStorageBucket(), imagePath));
}

export async function uploadSongRecording(
	songId: string,
	file: Blob,
	uid: string,
	meta: { extension: string; mimeType: string; recordingId: string }
): Promise<{ url: string; path: string }> {
	const path = `${COL.bands}/${BAND.id}/recordings/${uid}/${meta.recordingId}.${meta.extension}`;
	const storageRef = ref(getStorageBucket(), path);
	await uploadBytes(storageRef, file, {
		contentType: meta.mimeType.startsWith('audio/') ? meta.mimeType : `audio/${meta.extension}`,
		customMetadata: { songId, kind: 'songRecording' }
	});
	const url = await getDownloadURL(storageRef);
	return { url, path };
}

export async function saveSongRecordings(
	id: string,
	recordings: SongRecording[],
	uid: string
): Promise<void> {
	await updateDoc(songRef(id), {
		recordings,
		updatedBy: uid,
		updatedAt: serverTimestamp()
	});
}

export async function saveSongOriginalVideo(
	id: string,
	originalVideo: OriginalVideo | null,
	uid: string
): Promise<void> {
	await updateDoc(songRef(id), {
		originalVideo,
		updatedBy: uid,
		updatedAt: serverTimestamp()
	});
}

export async function deleteSongRecordingFile(path: string | undefined): Promise<void> {
	if (!path) return;
	await deleteObject(ref(getStorageBucket(), path));
}

function extensionForFile(file: File): string {
	const fromName = file.name.split('.').pop()?.toLowerCase();
	if (fromName && /^[a-z0-9]{2,5}$/.test(fromName)) return fromName;
	if (file.type === 'image/png') return 'png';
	if (file.type === 'image/webp') return 'webp';
	if (file.type === 'image/svg+xml' || file.type === 'image/svg') return 'svg';
	return 'jpg';
}

function contentTypeForFile(file: File): string {
	const ext = extensionForFile(file);
	if (ext === 'svg') return 'image/svg+xml';
	if (file.type && file.type.startsWith('image/')) return file.type;
	if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
	return `image/${ext}`;
}

function slugForStorage(value: string): string {
	return value
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '') || 'category';
}
