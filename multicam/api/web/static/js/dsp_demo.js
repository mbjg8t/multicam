const camera = document.getElementById('demo-camera');
const mode = document.getElementById('demo-mode');
const threshold = document.getElementById('demo-threshold');
const thresholdLabel = document.getElementById('demo-threshold-label');
const thresholdValue = document.getElementById('demo-threshold-value');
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
    try {
        if (!camera.value || document.hidden) return;
        const query = new URLSearchParams({
            camera: camera.value, demo: mode.value, threshold: threshold.value
        });
        const response = await fetch('/api/dsp-demo/frame?' + query, {cache: 'no-store'});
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
        statusText.textContent = 'Live';
    } catch (error) {
        if (version === selectionVersion) {
            clearPreview();
            statusText.textContent = error.message;
        }
    } finally {
        setTimeout(refreshFrame, 125);
    }
}

camera.addEventListener('change', () => {
    selectionVersion++;
    clearPreview();
    statusText.textContent = 'Switching camera…';
});
mode.addEventListener('change', () => {
    selectionVersion++;
    thresholdLabel.hidden = mode.value !== 'bright';
});
threshold.addEventListener('input', () => {
    selectionVersion++;
    thresholdValue.value = threshold.value;
});

refreshCameras();
refreshFrame();
