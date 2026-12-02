// Based on the Scratch Addons mediarecorder userscript bundled with TurboWarp
// (GPL-3.0), userscript.js:14-23,239-328.
import {download, withExtension} from './download.js';

export function createStageRecorder(vm, getTitle, wakeEditor, reportError) {
    const runtime = vm.runtime;
    const mimeType = ['video/webm; codecs=vp9', 'video/webm', 'video/mp4']
        .find(type => globalThis.MediaRecorder?.isTypeSupported(type));
    const extension = mimeType?.split(/[;/]/)[1];
    let session;

    function cleanup(recording) {
        clearTimeout(recording.timer);
        runtime.off('PROJECT_START', recording.begin);
        runtime.off('PROJECT_STOP_ALL', stop);
        const {engine, audioDestination, micSource, mic, stream} = recording;
        if (audioDestination) engine.inputNode.disconnect(audioDestination);
        micSource?.disconnect();
        for (const source of [audioDestination?.stream, mic, stream]) {
            source?.getTracks().forEach(track => track.stop());
        }
        session = undefined;
        wakeEditor();
    }

    function stop() {
        if (!session) return;
        if (session.recorder) {
            if (session.recorder.state !== 'inactive') session.recorder.stop();
        } else {
            cleanup(session);
        }
    }

    async function start(options) {
        if (session || !extension || !runtime.renderer.canvas.captureStream) return;
        const bounded = (value, fallback, min) =>
            Number.isFinite(value) ? Math.min(600, Math.max(min, value)) : fallback;
        const duration = bounded(options.duration, 30, 1);
        const delay = bounded(options.delay, 0, 0);
        const recording = {
            status: 'waiting',
            title: getTitle() || 'video',
            begin() {
                if (options.afterFlag && options.untilStop) runtime.once('PROJECT_STOP_ALL', stop);
                const deadline = Date.now() + delay * 1000;
                const tick = () => {
                    const remaining = deadline - Date.now();
                    if (remaining > 0) {
                        recording.status = String(Math.ceil(remaining / 1000));
                        recording.timer = setTimeout(tick, remaining % 1000 || 1000);
                        wakeEditor();
                    } else {
                        capture();
                    }
                };
                tick();
            },
        };
        session = recording;
        wakeEditor();

        function fail(error) {
            cleanup(recording);
            reportError(error, 'Project video recorder');
        }

        function capture() {
            try {
                const stream = recording.stream = runtime.renderer.canvas.captureStream();
                const engine = recording.engine = runtime.audioEngine;
                if (options.audio && engine) {
                    const destination = engine.audioContext.createMediaStreamDestination();
                    engine.inputNode.connect(destination);
                    recording.audioDestination = destination;
                    if (recording.mic) {
                        recording.micSource = engine.audioContext.createMediaStreamSource(recording.mic);
                        recording.micSource.connect(destination);
                    }
                }
                const audio = recording.audioDestination?.stream ?? recording.mic;
                if (audio) stream.addTrack(audio.getAudioTracks()[0]);

                const chunks = [];
                const recorder = new MediaRecorder(stream, {mimeType});
                recorder.ondataavailable = event => {
                    if (event.data.size) chunks.push(event.data);
                };
                recorder.onerror = event => {
                    recorder.onstop = null;
                    fail(event.error);
                };
                recorder.onstop = () => {
                    cleanup(recording);
                    if (chunks.length) {
                        download(new Blob(chunks, {type: recorder.mimeType}),
                            withExtension(recording.title, `.${extension}`));
                    }
                };
                recorder.start(1000);
                recording.recorder = recorder;
                recording.status = 'stop';
                recording.timer = setTimeout(stop, duration * 1000);
                wakeEditor();
            } catch (error) {
                fail(error);
            }
        }

        try {
            if (options.microphone && navigator.mediaDevices?.getUserMedia) {
                try {
                    const mic = await navigator.mediaDevices.getUserMedia({audio: true});
                    if (session !== recording) {
                        mic.getTracks().forEach(track => track.stop());
                        return;
                    }
                    recording.mic = mic;
                } catch (error) {
                    if (session !== recording) return;
                    if (error.name !== 'NotAllowedError' && error.name !== 'NotFoundError') throw error;
                }
            }
            if (options.afterFlag) runtime.once('PROJECT_START', recording.begin);
            else recording.begin();
        } catch (error) {
            fail(error);
        }
    }

    return {
        status: () => session?.status ?? (runtime.renderer.canvas.captureStream ? extension : undefined),
        start,
        stop,
    };
}
