const camera = document.getElementById('demo-camera');
const mode = document.getElementById('demo-mode');
const threshold = document.getElementById('demo-threshold');
const thresholdLabel = document.getElementById('demo-threshold-label');
const thresholdValue = document.getElementById('demo-threshold-value');
const thresholdTitle = document.getElementById('demo-threshold-title');
const color = document.getElementById('demo-color');
const colorLabel = document.getElementById('demo-color-label');
const thresholds = {bright: 220, motion: 25};
const preview = document.getElementById('demo-preview');
const statusText = document.getElementById('dsp-status');
let available = [];
let imageUrl;
let selectionVersion = 0;

function clearPreview() {
    preview.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
}

async function refreshCameras() {
    try {
        const response = await fetch('/api/dsp-demo', {cache: 'no-store'});
        if (!response.ok) throw new Error('Camera list unavailable');
        const {cameras} = await response.json();
        if (JSON.stringify(cameras) !== JSON.stringify(available)) {
            const previous = camera.value;
            available = cameras;
            camera.replaceChildren(...cameras.map(item => new Option(item.label, item.id)));
            if (cameras.some(item => item.id === previous)) camera.value = previous;
            if (camera.value !== previous) {
                selectionVersion++;
                clearPreview();
            }
        }
        camera.disabled = cameras.length === 0;
        if (camera.disabled) statusText.textContent = 'No live cameras';
    } catch (error) {
        statusText.textContent = error.message;
    } finally {
        setTimeout(refreshCameras, 2000);
    }
}

async function refreshFrame() {
    const version = selectionVersion;
    let delay = mode.value === 'qr' ? 250 : 125;
    try {
        if (!camera.value || document.hidden) return;
        const query = new URLSearchParams({
            camera: camera.value, demo: mode.value, threshold: threshold.value, color: color.value
        });
        const response = await fetch('/api/dsp-demo/frame?' + query, {cache: 'no-store'});
        if (mode.value === 'faces' && response.status === 429) return;
        if (!response.ok) {
            const {error} = await response.json();
            throw new Error(error || 'Preview unavailable');
        }
        const blob = await response.blob();
        if (version !== selectionVersion) return;
        const nextUrl = URL.createObjectURL(blob);
        if (imageUrl) URL.revokeObjectURL(imageUrl);
        imageUrl = nextUrl;
        preview.src = imageUrl;
        statusText.textContent = decodeURIComponent(response.headers.get('X-DSP-Result') || 'Live');
    } catch (error) {
        if (version === selectionVersion) {
            if (mode.value === 'faces') delay = 500;
            clearPreview();
            statusText.textContent = error.message;
        }
    } finally {
        setTimeout(refreshFrame, delay);
    }
}

camera.addEventListener('change', () => {
    selectionVersion++;
    clearPreview();
    statusText.textContent = 'Switching camera…';
});
mode.addEventListener('change', () => {
    selectionVersion++;
    thresholdLabel.hidden = !(mode.value in thresholds);
    colorLabel.hidden = mode.value !== 'color';
    if (!thresholdLabel.hidden) {
        threshold.value = thresholds[mode.value];
        thresholdValue.value = threshold.value;
        thresholdTitle.textContent = mode.value === 'motion' ? 'Motion threshold' : 'Threshold';
    }
    statusText.textContent = 'Switching demo…';
    clearPreview();
});
threshold.addEventListener('input', () => {
    selectionVersion++;
    thresholdValue.value = threshold.value;
    thresholds[mode.value] = threshold.value;
});
color.addEventListener('change', () => {
    selectionVersion++;
    clearPreview();
});

refreshCameras();
refreshFrame();
