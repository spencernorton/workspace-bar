// The logic in model.js: labels, the button model, renames and the accent
// pill. No GNOME Shell needed.
//   node --test tests/
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    accentPill,
    buildWorkspaceModel,
    contrastRatio,
    cubicBezier,
    displayClock,
    drawnColour,
    motionBlurDistance,
    renamedWorkspaceNames,
    workspaceAccessibleName,
    workspaceLabel,
} from '../model.js';

test('names and occupancy produce one button state per workspace', () => {
    const model = buildWorkspaceModel({
        count: 4,
        activeIndex: 1,
        names: ['Home', 'Code', 'Media'],
        occupied: [true, true, false, false],
    });

    assert.deepEqual(model, [
        {index: 0, label: 'Home', active: false, empty: false, visible: true},
        {index: 1, label: 'Code', active: true, empty: false, visible: true},
        {index: 2, label: 'Media', active: false, empty: true, visible: true},
        {index: 3, label: 'Workspace 4', active: false, empty: true, visible: true},
    ]);
});

test('unnamed and blank workspaces fall back to "Workspace N"', () => {
    assert.equal(workspaceLabel([], 0), 'Workspace 1');
    assert.equal(workspaceLabel(['Home', ''], 1), 'Workspace 2');
    assert.equal(workspaceLabel(['  '], 0), 'Workspace 1');
    assert.equal(workspaceLabel([' Home '], 0), 'Home');
});

test('accessible name carries position, selection and occupancy', () => {
    assert.equal(
        workspaceAccessibleName({index: 2, label: 'Media', active: true, empty: false}),
        'Workspace 3: Media, active, occupied');
    assert.equal(
        workspaceAccessibleName({index: 0, label: 'Home', active: false, empty: true}),
        'Workspace 1: Home, inactive, empty');
});

test('invalid model dimensions fail closed', () => {
    assert.throws(() => buildWorkspaceModel({count: -1, activeIndex: 0}), TypeError);
    assert.throws(() => buildWorkspaceModel({count: 2, activeIndex: 0.5}), TypeError);
});

test('with dynamic workspaces the trailing empty workspace is hidden unless active', () => {
    const visible = options => buildWorkspaceModel({count: 3, dynamic: true, ...options})
        .map(state => state.visible);

    assert.deepEqual(visible({activeIndex: 0, occupied: [true, true]}), [true, true, false]);
    assert.deepEqual(visible({activeIndex: 2, occupied: [true, true]}), [true, true, true]);
    // An occupied last workspace is only momentary (GNOME adds a new empty
    // one), but it is never hidden.
    assert.deepEqual(visible({activeIndex: 0, occupied: [true, true, true]}), [true, true, true]);
    // Static workspaces are always all shown.
    assert.deepEqual(
        buildWorkspaceModel({count: 3, activeIndex: 0, dynamic: false}).map(state => state.visible),
        [true, true, true]);
});

test('a rename changes only the edited workspace', () => {
    assert.deepEqual(renamedWorkspaceNames(['Home', 'Code', 'Media'], 1, 'Work'),
        ['Home', 'Work', 'Media']);
    // Unnamed workspaces before it stay unnamed, not "Workspace N".
    assert.deepEqual(renamedWorkspaceNames([], 2, 'Media'), ['', '', 'Media']);
    // Names kept for workspaces that do not exist right now survive.
    assert.deepEqual(renamedWorkspaceNames(['Home', 'Code', 'Media', 'Games', 'Notes'], 0, 'Start'),
        ['Start', 'Code', 'Media', 'Games', 'Notes']);
    // Surrounding space is trimmed.
    assert.deepEqual(renamedWorkspaceNames(['Home'], 0, '  Games '), ['Games']);
});

test('clearing a name leaves the workspace unnamed and drops trailing blanks', () => {
    assert.deepEqual(renamedWorkspaceNames(['Home', 'Code', 'Media'], 2, ''), ['Home', 'Code']);
    assert.deepEqual(renamedWorkspaceNames(['Home', '', 'Media'], 2, '   '), ['Home']);
    assert.deepEqual(renamedWorkspaceNames(['Home', 'Code', 'Media'], 1, ''), ['Home', '', 'Media']);
    assert.deepEqual(renamedWorkspaceNames(['Home'], 0, ''), []);
});

test('contrast ratio matches WCAG reference values', () => {
    assert.equal(contrastRatio([255, 255, 255], [0, 0, 0]), 21);
    assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
    assert.equal(contrastRatio([119, 119, 119], [119, 119, 119]), 1);
    assert.ok(Math.abs(contrastRatio([118, 118, 118], [255, 255, 255]) - 4.54) < 0.01);
});

// The accent colours St reports on GNOME Shell 50: upstream GNOME's, and the
// Yaru variants Ubuntu's GNOME Shell uses with a Yaru theme, for a dark and a
// light style. Ten accents each; brown is Ubuntu's addition.
const ACCENTS = {
    gnome: {
        blue: '#3584e4', teal: '#2190a4', green: '#3a944a', yellow: '#c88800', orange: '#ed5b00',
        red: '#e62d42', pink: '#d56199', purple: '#9141ac', slate: '#6f8396', brown: '#b39169',
    },
    'yaru dark': {
        blue: '#0073e5', teal: '#308280', green: '#4b8501', yellow: '#9f6c00', orange: '#d34615',
        red: '#da3450', pink: '#b34cb3', purple: '#7764d8', slate: '#657b69', brown: '#92714a',
    },
    'yaru light': {
        blue: '#0070de', teal: '#2e7e7c', green: '#488001', yellow: '#9a6800', orange: '#cb4314',
        red: '#d82b48', pink: '#ae4aae', purple: '#7360d7', slate: '#627766', brown: '#8c6c47',
    },
};
const rgb = hex => ({
    red: parseInt(hex.slice(1, 3), 16),
    green: parseInt(hex.slice(3, 5), 16),
    blue: parseInt(hex.slice(5, 7), 16),
});

test('the purple accent gives the established pill with a label lighter by a step', () => {
    // One step darker, rgb(167, 154, 230) has 7.33:1 as a colour but only
    // 6.7:1 as drawn where antialiasing blends a stroke 5% into the pill.
    assert.deepEqual(accentPill(rgb(ACCENTS['yaru dark'].purple)),
        {background: [21, 18, 39], foreground: [173, 162, 232]});
    assert.deepEqual(accentPill(rgb(ACCENTS.gnome.purple)),
        {background: [26, 12, 31], foreground: [195, 151, 209]});
});

test('a stroke drawn at 95% coverage blends the label towards the pill', () => {
    assert.deepEqual(drawnColour([200, 100, 0], [0, 100, 200]), [190, 100, 10]);
    assert.deepEqual(drawnColour([200, 100, 0], [0, 100, 200], 1), [200, 100, 0]);
    assert.ok(contrastRatio(drawnColour([167, 154, 230], [21, 18, 39]), [21, 18, 39]) < 7);
});

test('every accent gives a dark pill whose label keeps 7:1 as drawn', () => {
    for (const [palette, accents] of Object.entries(ACCENTS)) {
        assert.equal(Object.keys(accents).length, 10, palette);
        for (const [name, hex] of Object.entries(accents)) {
            const accent = rgb(hex);
            const {background, foreground} = accentPill(accent);
            const what = `${palette} ${name}`;
            assert.deepEqual(background,
                [accent.red, accent.green, accent.blue].map(c => Math.round(c * 0.18)), what);
            const drawn = contrastRatio(drawnColour(foreground, background), background);
            assert.ok(drawn >= 7, `${what}: ${drawn.toFixed(2)}:1 as drawn`);
            assert.ok(contrastRatio(foreground, background) > drawn, what);
            // The label keeps the accent's hue: lightened, never replaced by white.
            assert.notDeepEqual(foreground, [255, 255, 255], what);
        }
    }
});

test('the label is lightened no further than 7:1 as drawn needs', () => {
    for (const accents of Object.values(ACCENTS)) {
        for (const hex of Object.values(accents)) {
            const accent = rgb(hex);
            const {background, foreground} = accentPill(accent);
            const channels = [accent.red, accent.green, accent.blue];
            // Recover the step and check that the previous one fell short.
            const step = [...Array(21).keys()].find(s =>
                channels.every((c, i) => Math.round(c + (255 - c) * s / 20) === foreground[i]));
            assert.ok(step !== undefined);
            if (step > 0) {
                const previous = channels.map(c => Math.round(c + (255 - c) * (step - 1) / 20));
                assert.ok(contrastRatio(drawnColour(previous, background), background) < 7, hex);
            }
        }
    }
});

test('motion trails follow the signed velocity across refresh rates and disappear at rest', () => {
    assert.equal(motionBlurDistance(25, 1000 / 60), motionBlurDistance(12.5, 1000 / 120));
    assert.equal(motionBlurDistance(-20, 20), -8);
    assert.equal(motionBlurDistance(20, 20), 8);
    assert.equal(motionBlurDistance(500, 8), 28);
    assert.equal(motionBlurDistance(-500, 8), -28);
    assert.equal(motionBlurDistance(1, 20), 0);
    assert.equal(motionBlurDistance(0, 16), 0);
    assert.equal(motionBlurDistance(10, 0), 0);
});

test('whole-millisecond animation time becomes evenly spaced refreshes', () => {
    for (const rate of [60, 120, 144, 165, 240, 360, 480]) {
        for (const start of [0, 0.4, 0.999]) {
            const clock = displayClock(rate);
            const times = Array.from({length: 60}, (_, i) =>
                clock(Math.floor(start + i * 1000 / rate)));
            times.forEach((time, i) => assert.ok(Math.abs(time - i * 1000 / rate) < 1e-6,
                `${rate} Hz, refresh ${i}: ${time}`));
        }
    }
});

test('animation time skips the refreshes a display missed and follows an uneven clock', () => {
    const missed = displayClock(120);
    assert.equal(missed(0), 0);
    assert.ok(Math.abs(missed(25) - 25) < 1e-9);
    assert.ok(Math.abs(missed(33) - 100 / 3) < 1e-9);
    // Variable refresh: never further off than the reported time itself.
    const uneven = displayClock(120);
    for (const time of [0, 11, 17, 31, 36, 48, 63])
        assert.ok(Math.abs(uneven(time) - time) <= 1);
    // An unknown rate leaves the reported time as it is.
    const unknown = displayClock(0);
    for (const time of [8, 16, 25])
        assert.equal(unknown(time), time);
});

test('the slide curve matches its CSS definition', () => {
    const linear = cubicBezier(0.25, 0.25, 0.75, 0.75);
    const ease = cubicBezier(0.25, 0.1, 0.25, 1);
    for (const x of [0, 0.1, 0.5, 0.9, 1])
        assert.ok(Math.abs(linear(x) - x) < 1e-6);
    assert.ok(Math.abs(ease(0.5) - 0.8024) < 1e-3);
    assert.equal(ease(-1), 0);
    assert.equal(ease(2), 1);
});
