// SPDX-FileCopyrightText: 2026 Spencer Norton
//
// SPDX-License-Identifier: GPL-3.0-or-later

// The parts of Workspace Bar that need no GNOME Shell, so that Node can test
// them: what each button shows, what a rename writes back to the
// workspace-names setting, the colours of the active workspace, and the timing
// and directional blur distance of a workspace switch.

export function workspaceLabel(names, index) {
    return names[index]?.trim() || `Workspace ${index + 1}`;
}

export function buildWorkspaceModel({
    count,
    activeIndex,
    names = [],
    occupied = [],
    dynamic = false,
}) {
    if (!Number.isInteger(count) || count < 0)
        throw new TypeError('workspace count must be a non-negative integer');
    if (!Number.isInteger(activeIndex))
        throw new TypeError('active workspace index must be an integer');

    return Array.from({length: count}, (_, index) => {
        const active = index === activeIndex;
        const empty = !occupied[index];
        return {
            index,
            label: workspaceLabel(names, index),
            active,
            empty,
            // With dynamic workspaces GNOME keeps one empty workspace at the
            // end. It gets a button only while it is the active one.
            visible: !(dynamic && index === count - 1 && empty && !active),
        };
    });
}

export function workspaceAccessibleName({index, label, active, empty}) {
    const selection = active ? 'active' : 'inactive';
    const occupancy = empty ? 'empty' : 'occupied';
    return `Workspace ${index + 1}: ${label}, ${selection}, ${occupancy}`;
}

// The workspace-names list after workspace `index` is renamed to `name`.
// Every other entry is kept, including names for workspaces that do not exist
// right now. An empty name leaves the workspace unnamed, and trailing unnamed
// entries are dropped.
export function renamedWorkspaceNames(names, index, name) {
    const result = [...names];
    while (result.length <= index)
        result.push('');
    result[index] = name.trim();
    while (result.length > 0 && result.at(-1) === '')
        result.pop();
    return result;
}

function luminance(rgb) {
    const [r, g, b] = rgb.map(value => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG 2 contrast ratio of two [r, g, b] colours.
export function contrastRatio(a, b) {
    const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (lighter + 0.05) / (darker + 0.05);
}

// Antialiased text never quite reaches its colour: even the middle of a
// stroke can be the label colour blended 95% into the pill.
const STROKE_COVERAGE = 0.95;

// The label colour as it is drawn where a stroke covers `coverage` of a pixel.
export function drawnColour(foreground, background, coverage = STROKE_COVERAGE) {
    return foreground.map((c, i) => background[i] + (c - background[i]) * coverage);
}

// The active workspace is a pill in the accent colour darkened by 82%. Its
// label is the accent colour lightened towards white in 5% steps, stopping at
// the first step at which the label as drawn has at least 7:1 contrast
// against the pill.
export function accentPill({red, green, blue}) {
    const accent = [red, green, blue];
    const background = accent.map(c => Math.round(c * 0.18));
    let foreground = accent;
    for (let step = 0; step <= 20; step++) {
        foreground = accent.map(c => Math.round(c + (255 - c) * step / 20));
        if (contrastRatio(drawnColour(foreground, background), background) >= 7)
            break;
    }
    return {background, foreground};
}

export const MAX_TRAIL = 28;

// Signed travel during an 8 ms exposure, in logical pixels.
export function motionBlurDistance(delta, elapsedMs) {
    if (!(elapsedMs > 0))
        return 0;
    const distance = 8 * delta / elapsedMs;
    return Math.abs(distance) < 0.75 ? 0 : Math.max(-MAX_TRAIL, Math.min(MAX_TRAIL, distance));
}

// Elapsed animation time on a display that refreshes `rate` times a second.
// Clutter counts it in whole milliseconds, so evenly spaced frames get uneven
// steps: 8, 8 and 9 ms at 120 Hz, 4 and 5 ms at 240 Hz. Count refreshes
// instead, and follow the reported time if the two ever part by more than that
// rounding, as on a variable refresh rate.
export function displayClock(rate) {
    const interval = 1000 / rate;
    let reported = 0;
    let time = 0;
    return elapsed => {
        if (interval > 0 && Number.isFinite(interval))
            time += Math.round((elapsed - reported) / interval) * interval;
        reported = elapsed;
        if (Math.abs(time - elapsed) > 1)
            time = elapsed;
        return time;
    };
}

// The CSS cubic-bezier() timing function.
export function cubicBezier(x1, y1, x2, y2) {
    const at = (a, b, t) => ((3 * a - 3 * b + 1) * t + 3 * b - 6 * a) * t * t + 3 * a * t;
    return x => {
        if (x <= 0 || x >= 1)
            return x <= 0 ? 0 : 1;
        let low = 0;
        let high = 1;
        for (let i = 0; i < 24; i++) {
            const t = (low + high) / 2;
            if (at(x1, x2, t) < x)
                low = t;
            else
                high = t;
        }
        return at(y1, y2, (low + high) / 2);
    };
}
