import {guiText, guiTextArgs} from '../i18n.js';

export function localizeDefaultProject(template) {
    const project = structuredClone(template);
    const [stage, sprite] = project.targets;
    const first = {index: 1};
    // scratch-gui lib/default-project/project-data.js:29-33,42,54,64 and
    // lib/shared-messages.js:4-18. The stored Stage name stays literal (line 28).
    Object.values(stage.variables)[0][0] = guiText('gui.defaultProject.variable', 'my variable');
    stage.costumes[0].name = guiTextArgs('gui.sharedMessages.backdrop', 'backdrop{index}', first);
    sprite.name = guiTextArgs('gui.sharedMessages.sprite', 'Sprite{index}', first);
    sprite.costumes[0].name = guiTextArgs('gui.sharedMessages.costume', 'costume{index}', first);
    return project;
}
