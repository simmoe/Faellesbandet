/** Cut a centred circle out of a photo, undistorted, on the paper colour. */

const DEFAULT_FILL = '#f7f3ea';
const DEFAULT_SIZE = 1000;

export async function toCircleCrop(
	src: string,
	opts?: { size?: number; fill?: string }
): Promise<string> {
	const size = opts?.size ?? DEFAULT_SIZE;
	const img = await loadImage(src);
	const srcW = img.naturalWidth;
	const srcH = img.naturalHeight;
	if (srcW < 2 || srcH < 2) throw new Error('Kategori-billedet er tomt.');

	const out = document.createElement('canvas');
	out.width = size;
	out.height = size;
	const ctx = out.getContext('2d');
	if (!ctx) throw new Error('Kunne ikke tegne kategori-billedet.');

	ctx.fillStyle = opts?.fill ?? DEFAULT_FILL;
	ctx.fillRect(0, 0, size, size);
	ctx.save();
	ctx.beginPath();
	ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
	ctx.clip();
	const side = Math.min(srcW, srcH);
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(img, (srcW - side) / 2, (srcH - side) / 2, side, side, 0, 0, size, size);
	ctx.restore();
	return out.toDataURL('image/jpeg', 0.92);
}

function loadImage(src: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		if (!src.startsWith('data:')) img.crossOrigin = 'anonymous';
		img.onload = () => resolve(img);
		img.onerror = () => reject(new Error('Kunne ikke indlæse kategori-billedet.'));
		img.src = src;
	});
}
