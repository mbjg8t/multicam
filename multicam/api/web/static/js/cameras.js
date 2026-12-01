
let cameras = [];
let streams = [];
let viewState = null;
const openCameraSettings = new Set();
let lastLayerRenderKey = null;
let hardwareState = null;
let hardwarePortSelections = null;
let plannedHardwareChanges = null;
let hardwarePortStructureKey = null;
let hardwarePlanSequence = 0;
let hardwareApplyInProgress = false;
let hardwareSelectionPending = false;


async function api(url, options = {}) {
    const response = await fetch(url, options);

    if (!response.ok) {
        const text = await response.text();
        throw new Error(text || response.statusText);
    }

    return response.json();
}


async function powerOffPi() {
    if (hardwareApplyInProgress) return;
    const prompt = hardwareSelectionPending
        ? "Camera selections are still pending. Shut down with the saved boot overlays?"
        : "Shut down the Pi now?";
    if (!window.confirm(prompt)) return;
    const button = document.getElementById('poweroffButton');
    const status = document.getElementById('poweroffStatus');
    button.disabled = true;
    status.textContent = 'Requesting shutdown…';
    try {
        const response = await fetch('/api/hardware/poweroff', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({confirm: 'poweroff'})
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Shutdown request failed.');
        status.textContent = 'Shutdown requested. Wait for the Pi to halt, then disconnect power before swapping the camera.';
    } catch (error) {
        status.textContent = 'Shutdown unconfirmed. Check the Pi. ' + error.message;
        button.disabled = false;
    }
}


async function refresh() {
    [cameras, streams, viewState, hardwareState] = await Promise.all([
        api('/api/cameras'),
        api('/api/streams'),
        api('/api/state'),
        api('/api/hardware')
    ]);

    renderHardware();

    const layerRenderKey = JSON.stringify({
        cameras: cameras.map(camera => ({
            id: camera.id,
            name: camera.name,
            backend: camera.backend,
            vendor: camera.vendor,
            model: camera.model,
            serial: camera.serial
        })),
        streams: streams.map(stream => ({
            id: stream.id,
            running: stream.running,
            last_error: stream.last_error,
            has_frame: stream.has_frame,
            width: stream.width,
            height: stream.height,
            pixel_format: stream.pixel_format,
            dtype: stream.dtype
        })),
        layers: viewState.layers
    });

    if (layerRenderKey !== lastLayerRenderKey) {
        lastLayerRenderKey = layerRenderKey;
        renderLayers();
    }

    renderAvailableCameras();
}


async function refreshHardware() {
    hardwareState = await api('/api/hardware');
    renderHardware();
}


function selectedPortPayload() {
    return {ports: {...(hardwarePortSelections || {})}};
}


async function planHardwareConfiguration() {
    const sequence = ++hardwarePlanSequence;
    const proposed = document.getElementById('hardwareProposed');
    proposed.textContent = 'Building configuration proposal...';

    try {
        const plan = await api('/api/hardware/plan', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(selectedPortPayload())
        });
        if (sequence !== hardwarePlanSequence) return;
        plannedHardwareChanges = plan.changes;
        renderHardwareProposal();
    } catch (error) {
        if (sequence !== hardwarePlanSequence) return;
        plannedHardwareChanges = null;
        proposed.className = 'camera-info stream-error';
        proposed.textContent = error.message;
    }
}


function updateHardwarePort(portId, sensorId) {
    hardwarePortSelections ||= {};
    hardwarePortSelections[portId] = sensorId || null;
    hardwareSelectionPending = true;
    const result = document.getElementById('hardwareApplyResult');
    result.className = 'camera-info';
    result.textContent = 'Selection pending. Apply the overlays before rebooting.';
    plannedHardwareChanges = null;
    renderHardwareProposal();
    planHardwareConfiguration();
}


function renderHardwarePorts() {
    const container = document.getElementById('hardwarePortSelector');
    const ports = hardwareState?.ports || [];
    const sensors = hardwareState?.sensor_options || [];

    if (hardwarePortSelections === null) {
        hardwarePortSelections = Object.fromEntries(
            ports.map(port => [port.id, port.selected_sensor_id])
        );
    }

    const structureKey = JSON.stringify({
        ports: ports.map(port => ({
            id: port.id,
            name: port.name,
            description: port.description
        })),
        sensors: sensors.map(sensor => ({
            id: sensor.id,
            name: sensor.name
        }))
    });

    if (structureKey === hardwarePortStructureKey) {
        for (const port of ports) {
            const runtime = document.getElementById(
                `hardware-runtime-${port.id}`
            );
            if (runtime) {
                runtime.textContent = port.runtime_model
                    ? `Running now: ${port.runtime_model}`
                    : 'No runtime camera currently matched to this port';
            }
        }
        return;
    }

    hardwarePortStructureKey = structureKey;
    container.replaceChildren();
    for (const port of ports) {
        const card = document.createElement('div');
        card.className = 'hardware-port-card';

        const title = document.createElement('strong');
        title.textContent = port.name;
        card.append(title);

        const description = document.createElement('div');
        description.className = 'camera-info';
        description.textContent = port.description;
        card.append(description);

        const select = document.createElement('select');
        const none = document.createElement('option');
        none.value = '';
        none.textContent = 'None / no camera';
        select.append(none);

        for (const sensor of sensors) {
            const option = document.createElement('option');
            option.value = sensor.id;
            option.textContent = sensor.name;
            select.append(option);
        }

        select.value = hardwarePortSelections[port.id] || '';
        select.disabled = hardwareApplyInProgress;
        select.addEventListener('change', () => {
            updateHardwarePort(port.id, select.value);
        });
        card.append(select);

        const runtime = document.createElement('div');
        runtime.id = `hardware-runtime-${port.id}`;
        runtime.className = 'camera-info';
        runtime.textContent = port.runtime_model
            ? `Running now: ${port.runtime_model}`
            : 'No runtime camera currently matched to this port';
        card.append(runtime);
        container.append(card);
    }
}


function renderHardwareProposal() {
    const proposed = document.getElementById('hardwareProposed');
    const applyButton = document.getElementById('hardwareApplyButton');
    const changes = plannedHardwareChanges || [];

    proposed.className = 'camera-info';
    proposed.replaceChildren();
    applyButton.disabled = hardwareApplyInProgress || changes.length === 0;
    applyButton.textContent = hardwareState?.apply_enabled
        ? 'Apply Selected Overlays'
        : 'Apply (Setup Required)';
    applyButton.title = hardwareState?.apply_enabled
        ? 'Write the reviewed overlay configuration.'
        : 'Click for instructions to enable guarded configuration writes.';

    if (plannedHardwareChanges === null) {
        proposed.textContent =
            'Select the installed sensor for each port, then review the overlays.';
        return;
    }

    for (const change of changes) {
        const div = document.createElement('div');
        div.className = 'camera-info';
        const params = change.parameters || {};
        const paramText = Object.entries(params)
            .map(([key, value]) => value === true ? key : `${key}=${value}`)
            .join(',');
        let text = change.description;
        if (change.overlay) {
            text += ` | dtoverlay=${change.overlay}`;
            if (paramText) text += `,${paramText}`;
        }
        text += ' | reboot required';
        div.textContent = text;
        proposed.append(div);
    }
}


async function applyHardwareConfiguration() {
    const button = document.getElementById(
        'hardwareApplyButton'
    );
    const resultDiv = document.getElementById(
        'hardwareApplyResult'
    );

    if (hardwareApplyInProgress) return;
    hardwareApplyInProgress = true;
    hardwarePlanSequence++;
    button.disabled = true;
    document.querySelectorAll('#hardwarePortSelector select').forEach(select => {
        select.disabled = true;
    });
    resultDiv.textContent = 'Applying configuration...';

    try {
        const response = await fetch('/api/hardware/apply', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(selectedPortPayload())
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            const errors = result.errors || [];
            throw new Error(
                result.error ||
                errors.join(' | ') ||
                'Configuration apply failed'
            );
        }

        hardwareSelectionPending = false;
        let message = 'Boot configuration written and verified.';

        if (result.backup_path) {
            message += ` Backup: ${result.backup_path}.`;
        }

        if (result.reboot_required) {
            message += ' Reboot required.';
        }

        hardwarePortSelections = null;
        plannedHardwareChanges = null;
        hardwarePortStructureKey = null;
        try {
            await refreshHardware();
        } catch {
            message += ' Hardware status could not be refreshed.';
        }
        resultDiv.className = 'camera-info stream-ok';
        resultDiv.textContent = message;

        const report = result.config_report;
        if (report) {
            const saved = document.createElement('pre');
            saved.textContent = [
                report.path,
                report.camera_auto_detect,
                ...Object.entries(report.ports).map(([port, overlay]) =>
                    `${port.toUpperCase()}  ${overlay ?? 'No camera overlay'}`
                )
            ].join('\n');
            const details = document.createElement('details');
            details.open = true;
            const summary = document.createElement('summary');
            summary.textContent = 'Changes to config.txt';
            const diff = document.createElement('pre');
            diff.textContent = report.diff.join('\n') || 'No configuration lines changed.';
            details.append(summary, diff);
            resultDiv.append(saved, details);
        }
    } catch (error) {
        resultDiv.className = 'camera-info stream-error';
        resultDiv.textContent = error.message;
    } finally {
        hardwareApplyInProgress = false;
        document.querySelectorAll('#hardwarePortSelector select').forEach(select => {
            select.disabled = false;
        });
        renderHardwareProposal();
    }
}


function hardwareStatusClass(status) {
    return status === 'ready' ? 'stream-ok' : 'stream-error';
}


function renderHardware() {
    const summary = document.getElementById('hardwareSummary');
    const container = document.getElementById('hardwareList');
    const proposed = document.getElementById('hardwareProposed');
    if (!hardwareState) {
        summary.textContent = 'Hardware status unavailable';
        container.innerHTML = '';
        proposed.innerHTML = '';
        return;
    }

    const autoDetect =
        hardwareState.camera_auto_detect === null
            ? 'Unknown'
            : (hardwareState.camera_auto_detect ? 'On' : 'Off');

    summary.textContent =
        `${hardwareState.platform_model || hardwareState.platform} | ` +
        `Auto detect: ${autoDetect} | ` +
        `Reboot required: ${hardwareState.reboot_required ? 'Yes' : 'No'}`;

    container.innerHTML = '';
    proposed.innerHTML = '';
    renderHardwarePorts();

    if (hardwareState.entries.length === 0) {
        container.innerHTML =
            '<div class="empty">No provisioned CSI cameras detected</div>';
    } else hardwareState.entries.forEach(entry => {
        const div = document.createElement('div');
        div.className = 'layer';

        const runtime = entry.runtime;
        const configured = entry.configured;

        const runtimeName = runtime
            ? `${runtime.name} [${runtime.backend}]`
            : 'No runtime camera';

        const overlayText = configured
            ? configured.overlay
            : entry.status === 'ready' && hardwareState.camera_auto_detect
                ? 'Camera auto-detect enabled'
                : 'No explicit camera overlay';

        const portText =
            configured && configured.port_hint
                ? configured.port_hint
                : 'not explicitly assigned';

        const pathText =
            runtime && runtime.runtime_path
                ? runtime.runtime_path
                : '';

        div.innerHTML = `
            <div class="layer-title">
                <strong>${escapeHtml(runtimeName)}</strong>
                <span class="${hardwareStatusClass(entry.status)}">
                    ${escapeHtml(entry.status.toUpperCase())}
                </span>
            </div>

            <div class="camera-info">
                Boot overlay: ${escapeHtml(overlayText)}
                | Port hint: ${escapeHtml(portText)}
            </div>

            <div class="camera-info">
                ${escapeHtml(pathText)}
            </div>
        `;

        container.appendChild(div);
    });

    if (hardwareState.errors.length > 0) {
        const errorDiv = document.createElement('div');
        errorDiv.className = 'camera-info stream-error';
        errorDiv.textContent = hardwareState.errors.join(' | ');
        container.appendChild(errorDiv);
    }

    renderHardwareProposal();
}


function cameraById(id) {
    return cameras.find(c => c.id === id);
}


function streamById(id) {
    return streams.find(s => s.id === id);
}


function cameraLabel(camera) {
    if (!camera) {
        return 'Unknown camera';
    }

    return `${camera.name} [${camera.backend}]`;
}


function streamText(stream) {
    if (!stream) {
        return 'No stream status';
    }

    if (stream.last_error) {
        return `ERROR: ${stream.last_error}`;
    }

    if (!stream.running) {
        return 'Stream stopped';
    }

    if (!stream.has_frame) {
        return `Running - waiting for frame (${stream.frame_count} frames)`;
    }

    const details = [
        `${stream.width}x${stream.height}`,
        stream.pixel_format,
        stream.dtype,
        `${stream.frame_count} frames`
    ].filter(Boolean);

    return `Streaming - ${details.join(' | ')}`;
}


function renderLayers() {
    const container = document.getElementById('layerList');
    container.innerHTML = '';

    if (viewState.layers.length === 0) {
        syncLayerInspectors([]);
        container.innerHTML =
            '<div class="empty">No camera layers</div>';
        return;
    }

    const layers = [...viewState.layers].sort(
        (a, b) => a.z_order - b.z_order
    );

    layers.forEach((layer, index) => {
        const camera = cameraById(layer.camera_id);
        const stream = streamById(layer.camera_id);
        const streamClass =
            stream && stream.running && !stream.last_error
                ? 'stream-ok'
                : 'stream-error';

        const div = document.createElement('div');
        div.className = 'layer';

        div.innerHTML = `
            <div class="layer-title">
                <span class="layer-number">Layer ${index + 1}</span>
                <strong>${cameraLabel(camera)}</strong>
            </div>

            <div class="camera-info">
                ${camera ? `${camera.vendor || ''} ${camera.model || ''}`.trim() : ''}
                ${camera && camera.serial ? ` | Serial ${camera.serial}` : ''}
            </div>

            <div class="camera-info ${streamClass}">
                ${escapeHtml(streamText(stream))}
            </div>

            <div class="row">
                <label>
                    <input
                        type="checkbox"
                        ${layer.enabled ? 'checked' : ''}
                        onchange="setEnabled(
                            '${escapeJs(layer.camera_id)}',
                            this.checked
                        )"
                    >
                    Enabled
                </label>

                <span>Opacity</span>

                <input
                    class="opacity"
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value="${layer.opacity}"
                    oninput="
                        this.nextElementSibling.textContent =
                        Math.round(this.value * 100) + '%'
                    "
                    onchange="setOpacity(
                        '${escapeJs(layer.camera_id)}',
                        this.value
                    )"
                >

                <span class="value">
                    ${Math.round(layer.opacity * 100)}%
                </span>

                <span class="spacer"></span>

                <button onclick="toggleCameraSettings(
                    '${escapeJs(layer.camera_id)}'
                )">
                    Layer ${index + 1} settings
                </button>

                <button onclick="removeLayer(
                    '${escapeJs(layer.camera_id)}'
                )">
                    Remove
                </button>
            </div>

        `;

        container.appendChild(div);
    });
    syncLayerInspectors(layers);
}


function syncLayerInspectors(layers) {
    const dock = document.getElementById('layerInspectors');
    for (const panel of Array.from(dock.children)) {
        if (!layers.some(layer => layer.camera_id === panel.dataset.cameraId)) {
            openCameraSettings.delete(panel.dataset.cameraId);
            panel.remove();
        }
    }

    layers.forEach((layer, index) => {
        const id = layer.camera_id;
        if (!openCameraSettings.has(id)) return;
        let panel = document.getElementById('inspector-' + encodeURIComponent(id));
        if (!panel) {
            panel = document.createElement('details');
            panel.id = 'inspector-' + encodeURIComponent(id);
            panel.dataset.cameraId = id;
            panel.open = true;
            const summary = document.createElement('summary');
            const body = document.createElement('div');
            body.className = 'camera-settings open';
            body.id = 'settings-' + encodeURIComponent(id);
            body.textContent = 'Loading camera settings…';
            panel.append(summary, body);
            dock.appendChild(panel);
            loadCameraSettings(id);
        }
        panel.style.order = index;
        panel.firstElementChild.textContent =
            'Layer ' + (index + 1) + ' · ' + (cameraById(id)?.model || id) + ' settings';
    });
}


function toggleCameraSettings(cameraId) {
    const panel = document.getElementById('inspector-' + encodeURIComponent(cameraId));
    if (panel) {
        panel.open = !panel.open;
        return;
    }
    openCameraSettings.add(cameraId);
    syncLayerInspectors([...viewState.layers].sort((a, b) => a.z_order - b.z_order));
}


const cameraControlTimers = new Map();


function cameraControlSection(capability) {
    if (capability.metadata && capability.metadata.section) {
        return capability.metadata.section;
    }

    const id = capability.id;

    if (
        id === 'cooling_enable' ||
        id === 'cooling_target' ||
        id.includes('temperature')
    ) {
        return 'Sensor';
    }

    if (
        id === 'reverse_x' ||
        id === 'reverse_y'
    ) {
        return 'Orientation';
    }

    return 'Image';
}


function cameraControlDefault(capability) {
    if (
        capability.metadata &&
        capability.metadata.session_default !== undefined &&
        capability.metadata.session_default !== null
    ) {
        return capability.metadata.session_default;
    }

    if (
        capability.value !== undefined &&
        capability.value !== null
    ) {
        return capability.value;
    }

    return null;
}


function cameraSliderSpec(capability, value) {
    if (
        capability.metadata &&
        capability.metadata.ui === 'manual'
    ) {
        return null;
    }

    const minimum = Number(capability.minimum);
    const maximum = Number(capability.maximum);
    const current = Number(value);

    if (
        !Number.isFinite(minimum) ||
        !Number.isFinite(maximum) ||
        maximum <= minimum ||
        !Number.isFinite(current)
    ) {
        return null;
    }

    const useLog =
        minimum > 0 &&
        maximum / minimum >= 100;

    return {
        minimum,
        maximum,
        useLog
    };
}


function valueToSlider(value, spec) {
    value = Number(value);

    if (!spec.useLog) {
        return value;
    }

    const minLog = Math.log(spec.minimum);
    const maxLog = Math.log(spec.maximum);
    const valueLog = Math.log(
        Math.max(spec.minimum, value)
    );

    return (
        (valueLog - minLog) /
        (maxLog - minLog) *
        1000
    );
}


function sliderToValue(sliderValue, spec) {
    sliderValue = Number(sliderValue);

    if (!spec.useLog) {
        return sliderValue;
    }

    const minLog = Math.log(spec.minimum);
    const maxLog = Math.log(spec.maximum);

    return Math.exp(
        minLog +
        (sliderValue / 1000) *
        (maxLog - minLog)
    );
}


function scheduleCameraControl(
    cameraId,
    controlId,
    value,
    delay = 120
) {
    const key = cameraId + '|' + controlId;

    const existing = cameraControlTimers.get(key);

    if (existing) {
        clearTimeout(existing);
    }

    const timer = setTimeout(async () => {
        cameraControlTimers.delete(key);

        try {
            await setCameraControlValue(
                cameraId,
                controlId,
                value
            );
        } catch (error) {
            console.error(error);
            showStatus('Unable to update camera setting');
        }
    }, delay);

    cameraControlTimers.set(key, timer);
}


async function setCameraControlValue(
    cameraId,
    controlId,
    value
) {
    await api(
        '/api/cameras/' +
        encodeURIComponent(cameraId) +
        '/controls',
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                control_id: controlId,
                value: value
            })
        }
    );
}


function formatCameraValue(value) {
    const number = Number(value);

    if (!Number.isFinite(number)) {
        return String(value);
    }

    if (Number.isInteger(number)) {
        return String(number);
    }

    if (Math.abs(number) >= 100) {
        return number.toFixed(2).replace(/\\.?0+$/, '');
    }

    return number.toFixed(3).replace(/\\.?0+$/, '');
}


function cameraNumericControl(
    cameraId,
    capability,
    value
) {
    const defaultValue = cameraControlDefault(capability);

    const inputId =
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        capability.id;

    const sliderId =
        'slider-' +
        encodeURIComponent(cameraId) +
        '-' +
        capability.id;

    const spec = cameraSliderSpec(
        capability,
        value
    );

    let sliderHtml = '<span></span>';

    if (spec) {
        const sliderMin = spec.useLog
            ? 0
            : spec.minimum;

        const sliderMax = spec.useLog
            ? 1000
            : spec.maximum;

        const sliderStep = spec.useLog
            ? 1
            : (
                capability.step !== null &&
                capability.step !== undefined
                    ? capability.step
                    : 'any'
            );

        const sliderValue = valueToSlider(
            value,
            spec
        );

        sliderHtml = `
            <input
                class="control-slider"
                id="${sliderId}"
                type="range"
                min="${sliderMin}"
                max="${sliderMax}"
                step="${sliderStep}"
                value="${sliderValue}"
                oninput="cameraSliderChanged(
                    '${escapeJs(cameraId)}',
                    '${escapeJs(capability.id)}',
                    this.value,
                    ${spec.minimum},
                    ${spec.maximum},
                    ${spec.useLog ? 'true' : 'false'}
                )"
            >
        `;
    }

    const defaultHtml =
        defaultValue !== null
            ? `
                <div class="control-default">
                    Default:
                    ${escapeHtml(formatCameraValue(defaultValue))}
                    ${escapeHtml(capability.units || '')}
                </div>
            `
            : '';

    return `
        <div class="control-row">
            <div class="control-name">
                ${escapeHtml(capability.name)}
            </div>

            ${sliderHtml}

            <div class="control-value">
                <input
                    id="${inputId}"
                    type="number"
                    value="${escapeHtml(value ?? '')}"
                    ${
                        capability.step !== null &&
                        capability.step !== undefined
                            ? `step="${escapeHtml(capability.step)}"`
                            : 'step="any"'
                    }
                    ${
                        capability.minimum !== null &&
                        capability.minimum !== undefined
                            ? `min="${escapeHtml(capability.minimum)}"`
                            : ''
                    }
                    ${
                        capability.maximum !== null &&
                        capability.maximum !== undefined
                            ? `max="${escapeHtml(capability.maximum)}"`
                            : ''
                    }
                    onkeydown="cameraNumberKeyDown(
                        event,
                        '${escapeJs(cameraId)}',
                        '${escapeJs(capability.id)}'
                    )"
                    onchange="cameraNumberChanged(
                        '${escapeJs(cameraId)}',
                        '${escapeJs(capability.id)}'
                    )"
                >

                <span class="control-unit">
                    ${escapeHtml(capability.units || '')}
                </span>
            </div>

            ${
                defaultValue !== null
                    ? `
                        <button
                            class="control-reset"
                            title="Reset to default"
                            onclick="resetCameraControl(
                                '${escapeJs(cameraId)}',
                                '${escapeJs(capability.id)}',
                                ${JSON.stringify(defaultValue)}
                            )"
                        >↺</button>
                    `
                    : '<span></span>'
            }
        </div>

        ${defaultHtml}
    `;
}


function cameraBooleanControl(
    cameraId,
    capability,
    value
) {
    const defaultValue = cameraControlDefault(capability);

    const inputId =
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        capability.id;

    return `
        <div class="control-row">
            <div class="control-name">
                ${escapeHtml(capability.name)}
            </div>

            <div class="control-toggle">
                <input
                    id="${inputId}"
                    type="checkbox"
                    ${value ? 'checked' : ''}
                    onchange="cameraBooleanChanged(
                        '${escapeJs(cameraId)}',
                        '${escapeJs(capability.id)}',
                        this.checked
                    )"
                >
            </div>

            <span></span>

            ${
                defaultValue !== null
                    ? `
                        <button
                            class="control-reset"
                            title="Reset to default"
                            onclick="resetCameraControl(
                                '${escapeJs(cameraId)}',
                                '${escapeJs(capability.id)}',
                                ${JSON.stringify(defaultValue)}
                            )"
                        >↺</button>
                    `
                    : '<span></span>'
            }
        </div>

        ${
            defaultValue !== null
                ? `
                    <div class="control-default">
                        Default:
                        ${defaultValue ? 'On' : 'Off'}
                    </div>
                `
                : ''
        }
    `;
}


function cameraReadonlyControl(
    capability,
    value
) {
    return `
        <div class="control-row readonly">
            <div class="control-name">
                ${escapeHtml(capability.name)}
            </div>

            <div class="control-readonly-value">
                ${escapeHtml(value ?? '')}
                ${escapeHtml(capability.units || '')}
            </div>
        </div>
    `;
}


function cameraChoiceControl(cameraId, capability, value) {
    const options = (capability.choices || []).map(choice => `
        <option value="${escapeHtml(choice)}"
            ${String(choice) === String(value) ? 'selected' : ''}>
            ${escapeHtml(choice)}
        </option>
    `).join('');

    return `
        <div class="control-row">
            <label class="control-name" for="control-${
                encodeURIComponent(cameraId)
            }-${escapeHtml(capability.id)}">
                ${escapeHtml(capability.name)}
            </label>
            <select id="control-${encodeURIComponent(cameraId)}-${
                escapeHtml(capability.id)
            }" onchange="setCameraControl(
                '${escapeJs(cameraId)}',
                '${escapeJs(capability.id)}'
            )">${options}</select>
            <span></span><span></span>
        </div>
    `;
}


function cameraProfileSelectId(cameraId) {
    return (
        'camera-profile-' +
        encodeURIComponent(cameraId)
    );
}


function cameraProfileBar(cameraId, profiles) {
    const selectId = cameraProfileSelectId(cameraId);

    let options = `
        <option value="">Select profile...</option>
    `;

    for (const profile of profiles) {
        options += `
            <option value="${escapeHtml(profile.name)}">
                ${escapeHtml(profile.name)}
            </option>
        `;
    }

    return `
        <div class="camera-profile-bar">
            <label for="${selectId}">
                Profile:
            </label>

            <select id="${selectId}">
                ${options}
            </select>

            <button onclick="loadCameraProfile(
                '${escapeJs(cameraId)}'
            )">
                Load
            </button>

            <button onclick="saveCameraProfile(
                '${escapeJs(cameraId)}'
            )">
                Save As...
            </button>

            <button onclick="deleteCameraProfile(
                '${escapeJs(cameraId)}'
            )">
                Delete
            </button>
        </div>
    `;
}


function cameraOrientationSection(cameraId, orientation) {
    const prefix = 'orientation-' + encodeURIComponent(cameraId);

    return `
        <div class="settings-section camera-orientation">
            <div class="settings-section-title">
                Display Orientation
            </div>

            <div class="camera-info">
                Applied before alignment and live compositing. Changing it
                clears active alignment transforms.
            </div>

            <div class="orientation-controls">
                <label>
                    Rotate
                    <select id="${prefix}-rotation">
                        <option value="0" ${orientation.rotation_deg === 0 ? 'selected' : ''}>0°</option>
                        <option value="90" ${orientation.rotation_deg === 90 ? 'selected' : ''}>90° clockwise</option>
                        <option value="180" ${orientation.rotation_deg === 180 ? 'selected' : ''}>180°</option>
                        <option value="270" ${orientation.rotation_deg === 270 ? 'selected' : ''}>270° clockwise</option>
                    </select>
                </label>

                <label>
                    <input
                        id="${prefix}-flip-horizontal"
                        type="checkbox"
                        ${orientation.flip_horizontal ? 'checked' : ''}
                    >
                    Flip horizontal
                </label>

                <label>
                    <input
                        id="${prefix}-flip-vertical"
                        type="checkbox"
                        ${orientation.flip_vertical ? 'checked' : ''}
                    >
                    Flip vertical
                </label>

                <button onclick="setCameraOrientation(
                    '${escapeJs(cameraId)}'
                )">
                    Apply orientation
                </button>
            </div>
        </div>
    `;
}


function previewResolutionSection(cameraId, capability) {
    if (!capability) {
        return '';
    }

    const selectId =
        'preview-resolution-' + encodeURIComponent(cameraId);
    const value = (
        capability.current_value ?? capability.value ?? ''
    );
    const choices = capability.choices || [];
    const options = choices.map(choice => `
        <option
            value="${escapeHtml(choice)}"
            ${choice === value ? 'selected' : ''}
        >
            ${escapeHtml(choice)}
        </option>
    `).join('');

    return `
        <div class="settings-section preview-resolution">
            <div class="settings-section-title">
                Live Preview Resolution
            </div>

            <div class="camera-info">
                Restarts only this camera stream. Only memory-safe live modes
                are listed here; larger detected sensor modes remain available
                for high-resolution still capture. Changing geometry clears
                active alignment.
            </div>

            <div class="orientation-controls">
                <select id="${selectId}">
                    ${options}
                </select>

                <button onclick="setPreviewResolution(
                    '${escapeJs(cameraId)}'
                )">
                    Apply resolution
                </button>
            </div>
        </div>
    `;
}


function selectedCameraProfile(cameraId) {
    const select = document.getElementById(
        cameraProfileSelectId(cameraId)
    );

    if (!select) {
        return '';
    }

    return select.value;
}


async function saveCameraProfile(cameraId) {
    const name = window.prompt(
        'Camera profile name:'
    );

    if (!name || !name.trim()) {
        return;
    }

    try {
        const result = await api(
            '/api/camera-profiles',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    name: name.trim(),
                    camera_id: cameraId
                })
            }
        );

        await loadCameraSettings(cameraId);

        const select = document.getElementById(
            cameraProfileSelectId(cameraId)
        );

        if (select && result.profile) {
            select.value = result.profile.name;
        }

    } catch (error) {
        window.alert(
            'Unable to save camera profile: ' +
            error.message
        );
    }
}


async function loadCameraProfile(cameraId) {
    const profileName = selectedCameraProfile(cameraId);

    if (!profileName) {
        window.alert('Select a profile first.');
        return;
    }

    try {
        const result = await api(
            '/api/camera-profiles/' +
            encodeURIComponent(profileName) +
            '/load',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    camera_id: cameraId
                })
            }
        );

        await loadCameraSettings(cameraId);

        const select = document.getElementById(
            cameraProfileSelectId(cameraId)
        );

        if (select) {
            select.value = profileName;
        }

        if (
            result.errors &&
            result.errors.length > 0
        ) {
            window.alert(
                'Profile loaded with ' +
                result.errors.length +
                ' control error(s).'
            );
        }

    } catch (error) {
        window.alert(
            'Unable to load camera profile: ' +
            error.message
        );
    }
}


async function deleteCameraProfile(cameraId) {
    const profileName = selectedCameraProfile(cameraId);

    if (!profileName) {
        window.alert('Select a profile first.');
        return;
    }

    if (!window.confirm(
        'Delete camera profile "' +
        profileName +
        '"?'
    )) {
        return;
    }

    try {
        await api(
            '/api/camera-profiles/' +
            encodeURIComponent(profileName),
            {
                method: 'DELETE'
            }
        );

        await loadCameraSettings(cameraId);

    } catch (error) {
        window.alert(
            'Unable to delete camera profile: ' +
            error.message
        );
    }
}


async function loadCameraSettings(cameraId) {
    const panel = document.getElementById(
        'settings-' + encodeURIComponent(cameraId)
    );

    if (!panel || !openCameraSettings.has(cameraId)) {
        return;
    }

    try {
        const [data, orientationData] = await Promise.all([
            api(
                '/api/cameras/' +
                encodeURIComponent(cameraId) +
                '/capabilities'
            ),
            api(
                '/api/cameras/' +
                encodeURIComponent(cameraId) +
                '/orientation'
            )
        ]);

        if (!openCameraSettings.has(cameraId)) {
            return;
        }

        const currentPanel = document.getElementById(
            'settings-' + encodeURIComponent(cameraId)
        );

        if (!currentPanel) {
            return;
        }

        const supported = data.capabilities.filter(
            capability =>
                capability.id !== 'preview_resolution' &&
                capability.id !== 'pixel_format'
        );
        const previewResolution = data.capabilities.find(
            capability => capability.id === 'preview_resolution'
        );

        const sections = {
            Image: [],
            Sensor: [],
            Orientation: []
        };

        for (const capability of supported) {
            const section = cameraControlSection(capability);

            if (!sections[section]) {
                sections[section] = [];
            }

            sections[section].push(capability);
        }

        let profiles = [];

        try {
            const profileData = await api(
                '/api/camera-profiles'
            );

            profiles = profileData.profiles || [];

        } catch (error) {
            console.error(
                'Unable to load camera profiles:',
                error
            );
        }

        let html = cameraProfileBar(
            cameraId,
            profiles
        );

        const resetControls = supported.filter(control =>
            control.writable &&
            ['boolean', 'integer', 'float', 'choice'].includes(control.type) &&
            cameraControlDefault(control) !== null
        );
        html += `<button type="button" class="camera-reset-defaults"
            ${resetControls.length ? '' : 'disabled title="No camera defaults available"'}>
            Reset camera defaults</button>`;

        html += cameraOrientationSection(
            cameraId,
            orientationData.orientation
        );

        html += previewResolutionSection(
            cameraId,
            previewResolution
        );

        if (supported.length === 0) {
            html +=
                '<div class="settings-message">' +
                'No hardware camera controls reported.' +
                '</div>';
        }

        for (const [sectionName, capabilities] of
            Object.entries(sections)) {

            if (capabilities.length === 0) {
                continue;
            }

            html += `
                <div class="settings-section">
                    <div class="settings-section-title">
                        ${escapeHtml(sectionName)}
                    </div>
            `;

            for (const capability of capabilities) {
                const value =
                    capability.current_value !== null &&
                    capability.current_value !== undefined
                        ? capability.current_value
                        : capability.value;

                if (!capability.writable) {
                    html += cameraReadonlyControl(
                        capability,
                        value
                    );
                    continue;
                }

                if (capability.type === 'boolean') {
                    html += cameraBooleanControl(
                        cameraId,
                        capability,
                        value
                    );
                    continue;
                }

                if (capability.type === 'choice') {
                    html += cameraChoiceControl(
                        cameraId,
                        capability,
                        value
                    );
                    continue;
                }

                html += cameraNumericControl(
                    cameraId,
                    capability,
                    value
                );
            }

            html += '</div>';
        }

        currentPanel.innerHTML = html;
        const resetButton = currentPanel.querySelector('.camera-reset-defaults');
        resetButton.onclick = async () => {
            resetButton.disabled = true;
            const failed = [];
            // Manual exposure, gain and lens writes can disable automatic modes.
            const modeControls = ['focus_mode', 'auto_white_balance', 'auto_exposure'];
            const ordered = [...resetControls].sort((a, b) =>
                modeControls.indexOf(a.id) - modeControls.indexOf(b.id)
            );
            for (const control of ordered) {
                try {
                    await setCameraControlValue(cameraId, control.id, cameraControlDefault(control));
                } catch (error) {
                    failed.push(control.name);
                    console.error(error);
                }
            }
            await loadCameraSettings(cameraId);
            showStatus(failed.length
                ? 'Could not reset: ' + failed.join(', ')
                : 'Camera defaults restored');
        };


    } catch (error) {
        panel.innerHTML =
            '<div class="settings-message">' +
            'Unable to read camera settings: ' +
            escapeHtml(error.message) +
            '</div>';
    }
}


async function setCameraOrientation(cameraId) {
    const prefix = 'orientation-' + encodeURIComponent(cameraId);
    const rotation = document.getElementById(prefix + '-rotation');
    const horizontal = document.getElementById(
        prefix + '-flip-horizontal'
    );
    const vertical = document.getElementById(prefix + '-flip-vertical');

    if (!rotation || !horizontal || !vertical) {
        return;
    }

    try {
        await api(
            '/api/cameras/' +
            encodeURIComponent(cameraId) +
            '/orientation',
            {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    rotation_deg: Number(rotation.value),
                    flip_horizontal: horizontal.checked,
                    flip_vertical: vertical.checked
                })
            }
        );

        showStatus('Orientation saved; active alignment reset');
        await loadCameraSettings(cameraId);

    } catch (error) {
        console.error(error);
        showStatus('Unable to update camera orientation');
    }
}


async function setPreviewResolution(cameraId) {
    const select = document.getElementById(
        'preview-resolution-' + encodeURIComponent(cameraId)
    );

    if (!select || !select.value) {
        return;
    }

    if (!window.confirm(
        `Restart this camera using ${select.value} live preview resolution? ` +
        'Current alignment will be cleared.'
    )) {
        return;
    }

    try {
        await api(
            '/api/cameras/' +
            encodeURIComponent(cameraId) +
            '/preview-resolution',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    resolution: select.value
                })
            }
        );

        showStatus(
            'Preview resolution applied; stream restarting and alignment reset'
        );
        await refresh();

    } catch (error) {
        console.error(error);
        showStatus('Unable to change live preview resolution');
    }
}


function cameraSliderChanged(
    cameraId,
    controlId,
    sliderValue,
    minimum,
    maximum,
    useLog
) {
    const spec = {
        minimum: Number(minimum),
        maximum: Number(maximum),
        useLog: Boolean(useLog)
    };

    const value = sliderToValue(
        sliderValue,
        spec
    );

    const input = document.getElementById(
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        controlId
    );

    if (input) {
        const magnitude = Math.abs(value);

        if (magnitude >= 100) {
            input.value = Math.round(value);
        } else if (magnitude >= 10) {
            input.value = value.toFixed(2);
        } else {
            input.value = value.toFixed(3);
        }
    }

    scheduleCameraControl(
        cameraId,
        controlId,
        Number(input ? input.value : value)
    );
}


function cameraNumberChanged(
    cameraId,
    controlId
) {
    const input = document.getElementById(
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        controlId
    );

    if (!input) {
        return;
    }

    const value = Number(input.value);

    if (!Number.isFinite(value)) {
        return;
    }

    scheduleCameraControl(
        cameraId,
        controlId,
        value,
        0
    );
}


function cameraNumberKeyDown(
    event,
    cameraId,
    controlId
) {
    if (event.key !== 'Enter') {
        return;
    }

    event.preventDefault();

    cameraNumberChanged(
        cameraId,
        controlId
    );

    event.target.blur();
}


function cameraBooleanChanged(
    cameraId,
    controlId,
    value
) {
    scheduleCameraControl(
        cameraId,
        controlId,
        Boolean(value),
        0
    );
}


async function setCameraControl(cameraId, controlId) {
    const input = document.getElementById(
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        controlId
    );

    if (!input) {
        return;
    }

    try {
        await api(
            '/api/cameras/' +
            encodeURIComponent(cameraId) +
            '/controls',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    control_id: controlId,
                    value:
                        input.type === 'checkbox'
                            ? input.checked
                            : input.tagName === 'SELECT'
                                ? input.value
                                : Number(input.value)
                })
            }
        );

        showStatus('Camera setting updated');
        await loadCameraSettings(cameraId);

    } catch (error) {
        console.error(error);
        showStatus('Unable to update camera setting');
    }
}


async function resetCameraControl(
    cameraId,
    controlId,
    defaultValue
) {
    const input = document.getElementById(
        'control-' +
        encodeURIComponent(cameraId) +
        '-' +
        controlId
    );

    if (input) {
        if (input.type === 'checkbox') {
            input.checked = Boolean(defaultValue);
        } else {
            input.value = defaultValue;
        }
    }

    try {
        await setCameraControlValue(
            cameraId,
            controlId,
            defaultValue
        );

        showStatus('Camera setting reset');

        await loadCameraSettings(cameraId);

    } catch (error) {
        console.error(error);
        showStatus('Unable to reset camera setting');
    }
}


function renderAvailableCameras() {

    const select = document.getElementById('availableCamera');
    const button = document.getElementById('addLayerButton');

    // Preserve the user's selection when the periodic refresh rebuilds
    // the list of available cameras.
    const selectedCameraId = select.value;

    const used = new Set(
        viewState.layers.map(layer => layer.camera_id)
    );

    const available = cameras.filter(
        camera => !used.has(camera.id)
    );

    select.innerHTML = '';

    if (available.length === 0) {
        const option = document.createElement('option');
        option.textContent = 'No unused cameras available';
        option.value = '';
        select.appendChild(option);
        select.disabled = true;
        button.disabled = true;
        return;
    }

    select.disabled = false;
    button.disabled = false;

    for (const camera of available) {
        const option = document.createElement('option');
        option.value = camera.id;
        option.textContent = cameraLabel(camera);
        select.appendChild(option);
    }

    if (available.some(camera => camera.id === selectedCameraId)) {
        select.value = selectedCameraId;
    }
}


function escapeJs(value) {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'");
}


function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}


async function addLayer() {
    const select = document.getElementById('availableCamera');
    const cameraId = select.value;

    if (!cameraId) {
        return;
    }

    await api('/api/layers', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            camera_id: cameraId
        })
    });

    await refresh();
    showStatus('Camera layer added');
}


async function removeLayer(cameraId) {
    await api(
        '/api/layers/' + encodeURIComponent(cameraId),
        {method: 'DELETE'}
    );

    await refresh();
    showStatus('Camera layer removed');
}


async function setOpacity(cameraId, value) {
    viewState = await api(
        '/api/layers/' + encodeURIComponent(cameraId),
        {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                opacity: Number(value)
            })
        }
    );

    showStatus('Opacity updated');
}


async function setEnabled(cameraId, enabled) {
    viewState = await api(
        '/api/layers/' + encodeURIComponent(cameraId),
        {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                enabled: enabled
            })
        }
    );

    showStatus(enabled ? 'Camera layer enabled' : 'Camera layer disabled');
}


function showStatus(message) {
    const status = document.getElementById('status');
    status.textContent = message;

    setTimeout(() => {
        status.textContent = '';
    }, 1500);
}


refresh().catch(error => {
    console.error(error);
    alert(error);
});

// Keep diagnostics fresh without changing layer controls/state.
setInterval(() => {
    refresh().catch(console.error);
}, 2000);
