// List import and export follow TurboWarp's monitor container (GPL-3.0).
import Papa from 'papaparse';
import {download} from './download.js';
import {guiTextArgs} from './i18n.js';

export function parseListText(text, onValues, reportError) {
    try {
        const {data: rows} = Papa.parse(text);
        const columns = rows[0]?.length ?? 1;
        // `containers/list-monitor.jsx`: the column prompt is `gui.monitors.importListColumnPrompt`.
        const column = columns > 1 ? parseInt(window.prompt(guiTextArgs(
            'gui.monitors.importListColumnPrompt',
            'Which column should be used (1-{numberOfColumns})?',
            {numberOfColumns: columns})), 10) : NaN;
        onValues(Number.isNaN(column) ? text.replace(/\r/g, '').split('\n') :
            rows.map(row => row[column - 1]).filter(value => typeof value === 'string'));
    } catch (error) {
        reportError(error, 'Import list');
    }
}

export function importList(onValues, reportError) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,.tsv,.txt';
    input.onchange = async () => {
        try {
            const text = await input.files[0].text();
            parseListText(text, onValues, reportError);
        } catch (error) {
            reportError(error, 'Import list');
        }
    };
    input.click();
}

export function exportList(variable) {
    download(new Blob([variable.value.join('\r\n')], {type: 'text/plain;charset=utf-8'}), `${variable.name}.txt`);
}
