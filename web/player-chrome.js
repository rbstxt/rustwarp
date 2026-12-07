// scratch-gui components/tw-studioview/studioview.css:19-24 leaves the
// scrollbar's geometry, hover, and fade to the browser and OS.
const rail = document.createElement('div');
const extent = document.createElement('div');
rail.id = 'rustwarp-featured-scrollbar';
rail.hidden = true;
rail.setAttribute('aria-hidden', 'true');
rail.append(extent);
document.body.append(rail);

let mirroredOffset = 0;
const wake = () => window.dispatchEvent(new Event('rustwarp-player-chrome'));
rail.addEventListener('scroll', () => {
    if (rail.scrollTop !== mirroredOffset) wake();
});
// scratch-gui playground/render-interface.jsx:234-301 puts both the monitor
// overlays and the studio list inside the scrolling document. Our DOM overlays
// are siblings of the canvas, so wheel events at their edges need to cross it.
const documentWheel = [];
const takeWheel = event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || !event.deltaY) return;
    event.preventDefault();
    documentWheel.push(event.clientX, event.clientY, event.deltaY, event.deltaMode);
    wake();
};
window.rustwarpTakePlayerWheel = () => documentWheel.splice(0);
const canScroll = (element, delta) => delta < 0 ? element.scrollTop > 0 :
    Math.ceil(element.scrollTop + element.clientHeight) < element.scrollHeight;
rail.addEventListener('wheel', event => {
    if (!canScroll(rail, event.deltaY)) takeWheel(event);
}, {passive: false});
document.getElementById('stage-overlays')?.addEventListener('wheel', event => {
    if (!window.rustwarpHost?.scrollsPlayerDocument) return;
    const list = event.target.closest('.monitor-list-body');
    if (!list || !canScroll(list, event.deltaY)) takeWheel(event);
}, {passive: false});

window.rustwarpFeaturedScrollOffset = () =>
    !rail.hidden && rail.scrollTop !== mirroredOffset ? rail.scrollTop : NaN;

window.rustwarpSyncFeaturedScrollbar = (geometry, dark) => {
    if (!geometry.length) {
        rail.hidden = true;
        return;
    }
    const [left, top, width, height, clipTop, clipBottom, contentHeight, offset] = geometry;
    rail.style.left = `${left}px`;
    rail.style.top = `${top}px`;
    rail.style.width = `${width}px`;
    rail.style.height = `${height}px`;
    rail.style.clipPath = `inset(${clipTop}px 0 ${clipBottom}px 0)`;
    // scratch-gui lib/themes/global-styles.css:7
    rail.style.colorScheme = dark ? 'dark' : 'light';
    extent.style.height = `${contentHeight}px`;
    rail.hidden = false;
    rail.scrollTop = offset;
    mirroredOffset = rail.scrollTop;
};

// Observe a rem-sized box so changing the default font size can wake an idle canvas.
const remProbe = document.createElement('div');
remProbe.id = 'rustwarp-rem-probe';
document.body.append(remProbe);
new ResizeObserver(wake).observe(remProbe);
window.rustwarpRootFontSize = () => parseFloat(getComputedStyle(document.documentElement).fontSize);

// scratch-gui components/stage/stage.css:7-13,23-25: `.stage` has
// `border-radius: $space` (8px) and `border: 1px solid $ui-black-transparent`, so the inner
// stage content (the `<canvas>`) is clipped at the *content box* of an 8px-radiussed box: an
// effective 7px corner. RustWarp positions the DOM `#stage` at the inner (content) rect because
// egui paints the 1px border itself, so the DOM clip must use the CSS inner radius
// (`8px - 1px = 7px`) instead of `web/style.css`'s outer `0.5rem` to keep the white corner the
// same shape as TurboWarp (bug #16).
const stageEl = document.getElementById('stage');
if (stageEl) {
    // Match `calc($space - $stage-standard-border-width)`.
    const units = getComputedStyle(document.documentElement).fontSize;
    const rem = parseFloat(units) || 16;
    stageEl.style.borderRadius = `${0.5 * rem - 1}px`;
}
