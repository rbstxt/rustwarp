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
        // `userscript.js:218-226`: a stop while waiting for the green flag aborts and disposes.
        if (!session.recorder) {
            cleanup(session);
            return;
        }
        // `userscript.js:227`: a recorder that is still inactive during the countdown ignores
        // the stop; it keeps waiting for the fractional remainder to start it.
        if (session.recorder.state === 'inactive') return;
        session.recorder.stop();
    }

    async function start(options) {
        if (session || !extension || !runtime.renderer.canvas.captureStream) return;
        const bounded = (value, fallback, min) =>
            Number.isFinite(value) ? Math.min(600, Math.max(min, value)) : fallback;
        const duration = bounded(options.duration, 30, 1);
        const delay = bounded(options.delay, 0, 0);
        // mediarecorder/userscript.js:236-263: the countdown uses `Math.floor(delay)` whole
        // labels of 975ms each, followed by the fractional remainder.
        const roundedDelay = Math.floor(delay);
        const recording = {
            status: 'waiting',
            begin() {
                if (options.afterFlag && options.untilStop) runtime.once('PROJECT_STOP_ALL', stop);
                // `userscript.js:305-338` builds the stream, constructs the MediaRecorder and arms
                // the `secs * 1000` timeout BEFORE the delay countdown; `recorder.start(1000)` runs
                // only after the fractional remainder.
                if (!prepare()) return;
                const countdown = async () => {
                    for (let index = 0; index < roundedDelay; index++) {
                        if (session !== recording) return;
                        recording.status = String(roundedDelay - index);
                        wakeEditor();
                        await new Promise(resolve => setTimeout(resolve, 975));
                    }
                    if (session !== recording) return;
                    setTimeout(() => {
                        if (session !== recording) return;
                        recording.status = 'stop';
                        recording.recorder.start(1000);
                        wakeEditor();
                    }, (delay - roundedDelay) * 1000);
                };
                countdown();
            },
        };
        session = recording;
        wakeEditor();

        function fail(error) {
            cleanup(recording);
            reportError(error, 'Project video recorder');
        }

        function prepare() {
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

                const chunks = recording.chunks = [];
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
                        // mediarecorder/userscript.js:222-224: the file name uses the current
                        // project title at download time, falling back to "video".
                        download(new Blob(chunks, {type: recorder.mimeType}),
                            withExtension(getTitle() || 'video', `.${extension}`));
                    }
                };
                recording.recorder = recorder;
                // `userscript.js:314-315`: the timeout starts when the recorder is constructed,
                // i.e. before the countdown, not after `recorder.start`.
                recording.timer = setTimeout(stop, duration * 1000);
                return true;
            } catch (error) {
                fail(error);
                return false;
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
