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
