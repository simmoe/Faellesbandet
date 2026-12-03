/**
 * Overdub: play the existing take in the headphones, record a new voice
 * through a short vocal chain (body cut, presence, plate), and print one
 * mixed file. The previous take is set to a fixed peak and the new voice is
 * ridden to its sung level, so neither drowns the other. A count-in (1, 2, 3, clap) measures how late the clap arrives
 * against the click the singer actually heard, and that offset delays the
 * backing into the mix.
 */
import { scheduleClick } from './click';
import { applyMicDevice } from './micChoice';
import { openPlaybackTap, type PlaybackTap } from './playbackSink';
import { centerMono } from './recordAudio';
import type { RecordingSession, SongTake } from './recordAudio';

export type OverdubSession = RecordingSession;

function voiceConstraints(): MediaTrackConstraints {
	return applyMicDevice({
		channelCount: 1,
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: false,
		voiceIsolation: false,
		googEchoCancellation: false,
		googNoiseSuppression: false,
		googAutoGainControl: false,
		googHighpassFilter: false
	} as MediaTrackConstraints);
}

/**
 * Sung level of a signal: the power of the 50 ms windows that sit within
 * 20 dB of the loudest one. Pauses and room noise do not pull it down.
 */
function sungLevel(buffer: AudioBuffer): { peak: number; level: number } {
	const rate = buffer.sampleRate;
	const win = Math.max(1, Math.round(rate * 0.05));
	const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
	const powers: number[] = [];
	let peak = 0;
	for (let start = 0; start < buffer.length; start += win) {
		const end = Math.min(buffer.length, start + win);
		let sum = 0;
		for (const data of channels) {
			for (let i = start; i < end; i++) {
				const v = data[i];
				sum += v * v;
				const a = Math.abs(v);
				if (a > peak) peak = a;
			}
		}
		powers.push(sum / ((end - start) * channels.length));
	}
	const loudest = Math.max(0, ...powers);
	const sung = powers.filter((p) => p >= loudest * 0.01);
	const power = sung.length ? sung.reduce((a, b) => a + b, 0) / sung.length : 0;
	return { peak, level: Math.sqrt(power) };
}

/** dB to gain. */
const gainOf = (db: number) => Math.pow(10, db / 20);

/**
 * A Web Audio compressor adds its own makeup gain (the spec raises the gain
 * at full scale to the power 0.6). This is that gain for a hard knee, so a
 * limiter's ceiling can be set exactly.
 */
function autoMakeupDb(thresholdDb: number, ratio: number): number {
	return 0.6 * -thresholdDb * (1 - 1 / ratio);
}

/** The previous take peaks here in the mix, leaving room for the new voice. */
const BACKING_PEAK = 0.5;
/** Highest peak in the printed file. */
const CEILING_DB = -1.5;

/** One beat of the clap measurement. Slow enough that a clap can sit on the fourth. */
const COUNT_BEAT = 0.7;

/**
 * Onset of the clap after beat 1. `at` is seconds from beat 1.
 * A clap has a steep front, so the first sample that leaps well above the
 * room noise right before the peak is the edge we want.
 */
function loudest(chunks: { t: number; data: Float32Array }[], rate: number, beat1: number) {
	let samples = 0;
	let peak = 0;
	let peakAt = 0;
	for (const chunk of chunks) {
		for (let i = 0; i < chunk.data.length; i++) {
			const rel = chunk.t + i / rate - beat1;
			if (rel < 0) continue;
			samples += 1;
			const level = Math.abs(chunk.data[i]);
			if (level > peak) {
				peak = level;
				peakAt = rel;
			}
		}
	}
	let noise = 0;
	let noiseCount = 0;
	for (const chunk of chunks) {
		for (let i = 0; i < chunk.data.length; i++) {
			const rel = chunk.t + i / rate - beat1;
			if (rel < peakAt - 0.25 || rel > peakAt - 0.08) continue;
			noise += Math.abs(chunk.data[i]);
			noiseCount += 1;
		}
	}
	const floor = noiseCount ? noise / noiseCount : 0;
	const gate = Math.max(floor * 8, peak * 0.08);
	for (const chunk of chunks) {
		for (let i = 0; i < chunk.data.length; i++) {
			const rel = chunk.t + i / rate - beat1;
			if (rel < peakAt - 0.08 || rel > peakAt) continue;
			if (Math.abs(chunk.data[i]) >= gate) return { samples, peak, at: rel };
		}
	}
	return { samples, peak, at: peakAt };
}

const PROBE_SOURCE = `
class ClapProbe extends AudioWorkletProcessor {
	process(inputs, outputs) {
		const channel = inputs[0] && inputs[0][0];
		const out = outputs[0] && outputs[0][0];
		if (out) out.fill(0);
		if (channel && channel.length) {
			const copy = new Float32Array(channel);
			this.port.postMessage({ t: currentTime, samples: copy }, [copy.buffer]);
		}
		return true;
	}
}
registerProcessor('clap-probe', ClapProbe);
`;

/** Three clicks, then the singer claps on the fourth beat. */
async function clapMeasure(
	ctx: AudioContext,
	mic: AudioNode,
	onCue: () => void,
	out: AudioNode
): Promise<{ latency: number; songAt: number }> {
	const rate = ctx.sampleRate;
	const chunks: { t: number; data: Float32Array }[] = [];
	const url = URL.createObjectURL(new Blob([PROBE_SOURCE], { type: 'application/javascript' }));
	try {
		await ctx.audioWorklet.addModule(url);
	} catch {
		throw new Error('Kunne ikke måle forsinkelsen i den her browser.');
	} finally {
		URL.revokeObjectURL(url);
	}

	const probe = new AudioWorkletNode(ctx, 'clap-probe', {
		numberOfInputs: 1,
		numberOfOutputs: 1,
		outputChannelCount: [1],
		channelCount: 1,
		channelCountMode: 'explicit'
	});
	const sink = ctx.createGain();
	sink.gain.value = 0;
	mic.connect(probe);
	probe.connect(sink);
	sink.connect(out);

	const beat = COUNT_BEAT;
	const beat1 = ctx.currentTime + 0.35;
	const until = beat1 + 4 * beat;
	scheduleClick(ctx, beat1, false, out);
	scheduleClick(ctx, beat1 + beat, false, out);
	scheduleClick(ctx, beat1 + 2 * beat, false, out);
	onCue();

	try {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => resolve(), 5000);
			probe.port.onmessage = (event: MessageEvent<{ t: number; samples: Float32Array }>) => {
				const { t, samples } = event.data;
				if (!samples || samples.length === 0) return;
				chunks.push({ t, data: samples });
				if (t + samples.length / rate >= until) {
					clearTimeout(timer);
					resolve();
				}
			};
		});
	} finally {
		probe.port.onmessage = null;
		try {
			probe.disconnect();
			sink.disconnect();
			mic.disconnect(probe);
		} catch {
			// The context may already be closing.
		}
	}

	const heard = loudest(chunks, rate, beat1);
	const beat4 = 3 * beat;
	const raw = heard.at - beat4;
	if (heard.samples === 0 || heard.peak < 0.02) {
		throw new Error('Måling: ingen lyd i optagelsen.');
	}
	if (raw < 0 || raw > 0.7) {
		throw new Error(
			`Måling: top ${heard.peak.toFixed(2)} ved ${heard.at.toFixed(2)} s. Slag 4 er ${beat4.toFixed(2)} s.`
		);
	}
	return { latency: raw, songAt: beat1 + 4 * beat };
}

/** Measure the headphone round trip alone: three clicks, clap on four. Closes the context. */
export async function measureLatency(
	ctx: AudioContext,
	ready: Promise<unknown>,
	onCue: () => void = () => {}
): Promise<number> {
	let stream: MediaStream | null = null;
	try {
		await ready;
		if (ctx.state === 'suspended') await ctx.resume();
		stream = await navigator.mediaDevices.getUserMedia({ audio: voiceConstraints(), video: false });
		const mic = ctx.createMediaStreamSource(stream);
		const playback = await openPlaybackTap(ctx);
		try {
			const { latency } = await clapMeasure(ctx, mic, onCue, playback.node);
			return latency;
		} finally {
			playback.close();
		}
	} finally {
		for (const track of stream?.getTracks() ?? []) track.stop();
		void ctx.close();
	}
}

/** One bar of clicks at the chosen tempo. The song starts on the next downbeat. */
function scheduleCountIn(
	ctx: AudioContext,
	bpm: number,
	onBeat: (beat: number) => void,
	out: AudioNode
): { songAt: number; timers: ReturnType<typeof setTimeout>[] } {
	const beat = 60 / bpm;
	const t0 = ctx.currentTime + 0.3;
	const timers: ReturnType<typeof setTimeout>[] = [];
	for (let i = 0; i < 4; i++) {
		const at = t0 + i * beat;
		scheduleClick(ctx, at, i === 0, out);
		timers.push(setTimeout(() => onBeat(i + 1), Math.max(0, (at - ctx.currentTime) * 1000)));
	}
	return { songAt: t0 + 4 * beat, timers };
}

export interface OverdubOptions {
	bpm: number;
	/** Keep clicking in the headphones while recording. Never printed. */
	metronome: boolean;
	/** Measured round trip in seconds. null measures with a clap first. */
	latency: number | null;
	onCue?: (kind: 'clap' | 'count', beat: number) => void;
	onMeasured?: (latency: number) => void;
}

function pickMimeType(): { mimeType: string; extension: string } {
	const candidates = [
		'audio/webm;codecs=opus',
		'audio/webm',
		'audio/mp4;codecs=mp4a.40.2',
		'audio/mp4',
		'audio/ogg;codecs=opus'
	];
	for (const mimeType of candidates) {
		if (MediaRecorder.isTypeSupported(mimeType)) {
			if (mimeType.includes('mp4')) return { mimeType, extension: 'm4a' };
			if (mimeType.includes('ogg')) return { mimeType, extension: 'ogg' };
			return { mimeType, extension: 'webm' };
		}
	}
	return { mimeType: '', extension: 'webm' };
}

/** Short vocal plate: a few early taps, then a dark exponential tail. */
function vocalPlate(ctx: AudioContext): AudioBuffer {
	const seconds = 1.35;
	const rate = ctx.sampleRate;
	const length = Math.floor(rate * seconds);
	const buffer = ctx.createBuffer(2, length, rate);
	const taps = [0.011, 0.017, 0.029, 0.041, 0.057];
	const gains = [0.46, 0.32, 0.2, 0.13, 0.08];
	for (let ch = 0; ch < 2; ch++) {
		const data = buffer.getChannelData(ch);
		const offset = ch === 0 ? 0 : Math.floor(rate * 0.006);
		for (let t = 0; t < taps.length; t++) {
			const i = Math.floor(taps[t] * rate) + offset;
			if (i >= 0 && i < length) data[i] += gains[t];
		}
		let seed = 1601 + ch * 97;
		const rand = () => {
			seed = (seed * 48271) % 2147483647;
			return (seed / 2147483647) * 2 - 1;
		};
		let low = 0;
		const cutoff = ch === 0 ? 0.11 : 0.14;
		for (let i = Math.floor(rate * 0.018); i < length; i++) {
			low += cutoff * (rand() - low);
			data[i] += low * Math.exp(-2.4 * (i / rate)) * 0.5;
		}
		let peak = 0;
		for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(data[i]));
		const scale = peak > 0 ? 0.8 / peak : 1;
		for (let i = 0; i < length; i++) data[i] *= scale;
	}
	return buffer;
}

export async function startOverdub(
	ctx: AudioContext,
	ready: Promise<unknown>,
	backingBytes: Promise<ArrayBuffer>,
	onLevel: (level: number) => void,
	onFinished: () => void,
	options: OverdubOptions
): Promise<OverdubSession> {
	const bpm = Math.min(240, Math.max(30, options.bpm || 100));
	const onCue = options.onCue ?? (() => {});
	const { mimeType, extension } = pickMimeType();
	let stream: MediaStream | null = null;
	let playback: PlaybackTap | null = null;
	try {
		await ready;
		if (ctx.state === 'suspended') await ctx.resume();

		const [micStream, backing] = await Promise.all([
			navigator.mediaDevices.getUserMedia({ audio: voiceConstraints(), video: false }),
			backingBytes.then((bytes) => ctx.decodeAudioData(bytes.slice(0)))
		]);
		stream = micStream;
		const mic = centerMono(ctx, ctx.createMediaStreamSource(micStream));
		playback = await openPlaybackTap(ctx);
		const monitor = playback.node;

		const rumble = ctx.createBiquadFilter();
		rumble.type = 'highpass';
		rumble.frequency.value = 105;
		rumble.Q.value = 0.7;

		const body = ctx.createBiquadFilter();
		body.type = 'peaking';
		body.frequency.value = 260;
		body.Q.value = 0.8;
		body.gain.value = -1.4;

		const presence = ctx.createBiquadFilter();
		presence.type = 'peaking';
		presence.frequency.value = 3400;
		presence.Q.value = 0.85;
		presence.gain.value = 2.5;

		const air = ctx.createBiquadFilter();
		air.type = 'highshelf';
		air.frequency.value = 10000;
		air.gain.value = 1.1;

		const vocal = ctx.createDynamicsCompressor();
		vocal.threshold.value = -18;
		vocal.knee.value = 12;
		vocal.ratio.value = 2.6;
		vocal.attack.value = 0.008;
		vocal.release.value = 0.16;

		const predelay = ctx.createDelay(0.1);
		predelay.delayTime.value = 0.028;

		const sendHp = ctx.createBiquadFilter();
		sendHp.type = 'highpass';
		sendHp.frequency.value = 200;
		sendHp.Q.value = 0.7;

		const plate = ctx.createConvolver();
		plate.buffer = vocalPlate(ctx);

		const tailLp = ctx.createBiquadFilter();
		tailLp.type = 'lowpass';
		tailLp.frequency.value = 6400;
		tailLp.Q.value = 0.7;

		// Rides the new voice to the level of the previous take. Set from the
		// sung level after the vocal compressor, see `ride` below.
		const backingLevel = sungLevel(backing);
		const printedGain = backingLevel.peak > 0 ? Math.min(2, BACKING_PEAK / backingLevel.peak) : 1;
		const voiceTarget = Math.max(0.01, backingLevel.level * printedGain);
		const makeup = ctx.createGain();
		let voiceLevel = gainOf(-20);
		makeup.gain.value = Math.min(8, Math.max(0.125, voiceTarget / voiceLevel));
		const dry = ctx.createGain();
		dry.gain.value = 1;
		const wet = ctx.createGain();
		wet.gain.value = 0.16;
		const voiceMonitor = ctx.createGain();
		voiceMonitor.gain.value = 0;

		mic.connect(rumble);
		rumble.connect(body);
		body.connect(presence);
		presence.connect(air);
		air.connect(vocal);
		vocal.connect(makeup);
		makeup.connect(dry);
		makeup.connect(predelay);
		makeup.connect(voiceMonitor);
		predelay.connect(sendHp);
		sendHp.connect(plate);
		plate.connect(tailLp);
		tailLp.connect(wet);
		const plateMonitor = ctx.createGain();
		plateMonitor.gain.value = 0;
		tailLp.connect(plateMonitor);
		voiceMonitor.connect(monitor);
		plateMonitor.connect(monitor);

		const heard = ctx.createGain();
		heard.gain.value = 0.88;
		const printed = ctx.createGain();
		printed.gain.value = printedGain;
		const align = ctx.createDelay(0.8);
		align.delayTime.value = 0;

		const backingSrc = ctx.createBufferSource();
		backingSrc.buffer = backing;
		backingSrc.connect(heard);
		backingSrc.connect(align);
		align.connect(printed);
		heard.connect(monitor);

		const mix = ctx.createGain();
		mix.gain.value = 1;
		const voiceAlign = ctx.createDelay(0.15);
		voiceAlign.delayTime.value = 0;
		dry.connect(voiceAlign);
		wet.connect(voiceAlign);
		voiceAlign.connect(mix);
		printed.connect(mix);

		// Brickwall at -6 dBFS, then a fixed gain so a full-scale sum lands
		// on the ceiling after the compressor's own makeup.
		const limitDb = -6;
		const limitRatio = 20;
		const limit = ctx.createDynamicsCompressor();
		limit.threshold.value = limitDb;
		limit.knee.value = 0;
		limit.ratio.value = limitRatio;
		limit.attack.value = 0.001;
		limit.release.value = 0.08;
		const ceiling = ctx.createGain();
		const fullScaleOut = limitDb * (1 - 1 / limitRatio) + autoMakeupDb(limitDb, limitRatio);
		ceiling.gain.value = gainOf(CEILING_DB - fullScaleOut);

		const analyser = ctx.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.55;
		const dest = ctx.createMediaStreamDestination();
		mix.connect(limit);
		limit.connect(ceiling);
		ceiling.connect(dest);
		vocal.connect(analyser);

		const rider = ctx.createAnalyser();
		rider.fftSize = 2048;
		vocal.connect(rider);
		const rideData = new Float32Array(rider.fftSize);
		let sungSeconds = 0;
		let lastRide = 0;
		/** Follow the sung level of the new voice and pull it to the previous take. */
		const ride = () => {
			const now = ctx.currentTime;
			const dt = lastRide ? Math.min(0.2, now - lastRide) : 0.05;
			lastRide = now;
			rider.getFloatTimeDomainData(rideData);
			let sum = 0;
			for (let i = 0; i < rideData.length; i++) sum += rideData[i] * rideData[i];
			const rms = Math.sqrt(sum / rideData.length);
			if (rms < gainOf(-45)) return;
			if (sungSeconds > 2 && rms < voiceLevel * 0.1) return;
			sungSeconds += dt;
			const tau = sungSeconds < 2 ? 0.3 : 1.5;
			const k = 1 - Math.exp(-dt / tau);
			voiceLevel = Math.sqrt(voiceLevel * voiceLevel + k * (rms * rms - voiceLevel * voiceLevel));
			const gain = Math.min(8, Math.max(0.125, voiceTarget / voiceLevel));
			makeup.gain.setTargetAtTime(gain, now, 0.25);
		};

		const chunks: BlobPart[] = [];
		let recorder: MediaRecorder;
		try {
			recorder = mimeType
				? new MediaRecorder(dest.stream, { mimeType, audioBitsPerSecond: 256000 })
				: new MediaRecorder(dest.stream, { audioBitsPerSecond: 192000 });
		} catch {
			recorder = new MediaRecorder(dest.stream);
		}
		const usedType = recorder.mimeType || mimeType || 'audio/webm';
		const usedExt = usedType.includes('mp4') ? 'm4a' : usedType.includes('ogg') ? 'ogg' : extension;
		recorder.ondataavailable = (event) => {
			if (event.data.size > 0) chunks.push(event.data);
		};

		const timeData = new Uint8Array(analyser.fftSize);
		let raf = 0;
		const tick = () => {
			analyser.getByteTimeDomainData(timeData);
			let sum = 0;
			for (let i = 0; i < timeData.length; i++) {
				const v = (timeData[i] - 128) / 128;
				sum += v * v;
			}
			onLevel(Math.min(1, Math.sqrt(sum / timeData.length) * 3.2));
			raf = requestAnimationFrame(tick);
		};

		let stopped = false;
		let tail: ReturnType<typeof setTimeout> | null = null;
		let stopPromise: Promise<SongTake> | null = null;
		let startedAt = 0;
		let countTimers: ReturnType<typeof setTimeout>[] = [];
		let metroTimer: ReturnType<typeof setInterval> | null = null;
		let rideTimer: ReturnType<typeof setInterval> | null = null;

		const teardown = () => {
			if (rideTimer) clearInterval(rideTimer);
			if (tail) clearTimeout(tail);
			for (const timer of countTimers) clearTimeout(timer);
			if (metroTimer) clearInterval(metroTimer);
			cancelAnimationFrame(raf);
			onLevel(0);
			try {
				backingSrc.stop();
			} catch {
				// already ended
			}
			for (const track of micStream.getTracks()) track.stop();
			playback?.close();
			void ctx.close();
		};

		const stop = () => {
			if (!stopPromise) {
				stopPromise = new Promise<SongTake>((resolve, reject) => {
					stopped = true;
					if (tail) clearTimeout(tail);
					const finish = () => {
						teardown();
						const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
						const blob = new Blob(chunks, { type: usedType });
						if (blob.size < 64) {
							reject(new Error('Optagelsen blev for kort.'));
							return;
						}
						resolve({ blob, mimeType: usedType, extension: usedExt, durationMs });
					};
					recorder.addEventListener(
						'error',
						() => {
							teardown();
							reject(new Error('Optagelsen fejlede.'));
						},
						{ once: true }
					);
					recorder.addEventListener('stop', finish, { once: true });
					if (recorder.state === 'inactive') finish();
					else recorder.stop();
				});
			}
			return stopPromise;
		};

		backingSrc.onended = () => {
			if (stopped) return;
			tail = setTimeout(() => onFinished(), 700);
		};

		let latency = options.latency;
		let songAt: number;
		if (latency == null) {
			const measured = await clapMeasure(ctx, mic, () => onCue('clap', 4), monitor);
			latency = measured.latency;
			songAt = measured.songAt;
			options.onMeasured?.(latency);
		} else {
			const counted = scheduleCountIn(ctx, bpm, (beat) => onCue('count', beat), monitor);
			songAt = counted.songAt;
			countTimers = counted.timers;
			const wait = (songAt - ctx.currentTime - 0.08) * 1000;
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		}
		if (latency >= 0) {
			align.delayTime.value = Math.min(0.8, latency);
			voiceAlign.delayTime.value = 0;
		} else {
			align.delayTime.value = 0;
			voiceAlign.delayTime.value = Math.min(0.15, -latency);
		}

		const startAt = Math.max(songAt, ctx.currentTime + 0.03);
		if (options.metronome) {
			const beat = 60 / bpm;
			let next = startAt;
			const schedule = () => {
				while (next < ctx.currentTime + 0.6) {
					const index = Math.round((next - startAt) / beat);
					scheduleClick(ctx, next, index % 4 === 0, monitor);
					next += beat;
				}
			};
			schedule();
			metroTimer = setInterval(schedule, 200);
		}

		raf = requestAnimationFrame(tick);
		rideTimer = setInterval(ride, 50);
		startedAt = performance.now();
		recorder.start(1000);
		backingSrc.start(startAt);

		return { stop };
	} catch (err) {
		for (const track of stream?.getTracks() ?? []) track.stop();
		playback?.close();
		void ctx.close();
		throw err;
	}
}
