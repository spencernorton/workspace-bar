import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

async function readStage(rect) {
    const content = global.stage.paint_to_content(rect, 1, null, Clutter.PaintFlag.NO_CURSORS);
    const stream = Gio.MemoryOutputStream.new_resizable();
    try {
        return await Shell.Screenshot.composite_to_stream(
            content.get_texture(), 0, 0, rect.width, rect.height, 1, null, 0, 0, 1, stream);
    } finally {
        stream.close(null);
    }
}

// A one-pixel light on black exposes missing samples, double images, and blur
// in the perpendicular direction. Paint all four texel phases and both axes.
async function checkTrailPixels(Effect, {wait, expect}) {
    const card = new St.Widget({
        x: 100, y: 120, width: 160, height: 160, style: 'background-color: black;',
    });
    const dot = new St.Widget({x: 80, y: 80, width: 1, height: 1, style: 'background-color: white;'});
    card.add_child(dot);
    Main.uiGroup.add_child(card);
    try {
        const effect = new Effect();
        card.add_effect(effect);
        await wait(30);
        for (const vertical of [false, true]) {
            for (const offset of [0, 1, 2, 3]) {
                dot.set_position(80 + offset, 80 + offset);
                for (const trail of [-28, 9, 28, 0]) {
                    effect.setTrail(vertical ? 0 : trail, vertical ? trail : 0);
                    await wait(20);
                    const [x, y] = card.get_transformed_position();
                    const rect = new Mtk.Rectangle({x: Math.round(x), y: Math.round(y), width: 160, height: 160});
                    const pixbuf = await readStage(rect);
                    if (Math.abs(trail) === 28) {
                        const source = effect._frame?.source.texture;
                        const strip = effect._frame?.tail.texture;
                        expect(strip && strip.get_width() === (vertical ? source.get_width() : Math.ceil(source.get_width() / 4)) &&
                            strip.get_height() === (vertical ? Math.ceil(source.get_height() / 4) : source.get_height()),
                        'A wide trail did not use the reduced directional texture');
                    }
                    const pixels = pixbuf.get_pixels();
                    const line = 80 + offset;
                    const read = (i, across) => {
                        i += line - 36;
                        const px = vertical ? across : i;
                        const py = vertical ? i : across;
                        return pixels[py * pixbuf.get_rowstride() + px * pixbuf.get_n_channels()];
                    };
                    const samples = Array.from({length: 73}, (_, i) => read(i, line));
                    const lit = samples.flatMap((v, i) => v > 1 ? [i] : []);
                    const tag = `${vertical ? 'vertical' : 'horizontal'} trail ${trail}, phase ${offset}: ${lit}`;
                    expect(lit.length > 0, `The light disappeared at ${tag}`);
                    expect(samples.every((_v, i) => read(i, line - 1) < 2 && read(i, line + 1) < 2),
                        `Blur crossed the direction of travel at ${tag}`);
                    if (!trail) {
                        expect(lit.length === 1 && lit[0] === 36, `The light stayed blurred at ${tag}`);
                    } else {
                        const head = trail > 0 ? lit.at(-1) : lit[0];
                        expect(Math.abs(head - 36) <= 1 && lit.length >= Math.abs(trail) * 0.65 &&
                            lit.at(-1) - lit[0] + 1 === lit.length, `Broken directional exposure at ${tag}`);
                    }
                }
            }
        }
    } finally {
        card.destroy();
    }
}

// What is painted counts: a transition can advance without the scene it moves.
async function checkEveryMonitorMoves(controller, buttons, {wait, expect}) {
    buttons[1].emit('clicked', 1);
    const {monitors} = controller._switchData;
    const painted = new Map(monitors.map(({index}) => [index, []]));
    const layout = new Mtk.Rectangle();
    const id = global.stage.connect('after-paint', (_stage, view) => {
        view.get_layout(layout);
        const {index} = Main.layoutManager.monitors.find(({x, y}) => x === layout.x && y === layout.y);
        const scene = controller._switchData?.monitors.find(monitor => monitor.index === index);
        if (scene)
            painted.get(index).push(scene.progress);
    });
    try {
        await wait(600);
    } finally {
        global.stage.disconnect(id);
    }
    for (const [index, progress] of painted) {
        const tag = `on monitor ${index}: ${progress.map(p => p.toFixed(3))}`;
        expect(progress.length >= 5 && progress.at(-1) - progress[0] > 0.8, `The slide did not move ${tag}`);
        expect(progress.every((p, i) => !i || p >= progress[i - 1]), `The slide moved backwards ${tag}`);
    }
    buttons[0].emit('clicked', 1);
    await wait(500);
}

async function checkInterruptedScenes(controller, buttons, {wait, expect}) {
    const {LEFT, RIGHT} = Meta.MotionDirection;
    // Keep the active workspace in every synthetic scene. Shell uses it to
    // initialize each real monitor group before the animation starts.
    buttons[1].emit('clicked', 1);
    await wait(450);
    const prototype = Object.getPrototypeOf(controller);
    const original = prototype.animateSwitch;
    const animate = (from, to, direction) => controller.animateSwitch(from, to, direction, () => {});
    try {
        for (const scenario of ['duplicate cancel', 'flipped', 'redirected', 'expired']) {
            animate(0, 1, RIGHT);
            const positions = new Map();
            const fullDuration = controller._switchData.monitors[0].get_transition('progress').get_duration();
            for (const monitor of controller._switchData.monitors) {
                const [a, b] = monitor.getSnapPoints();
                monitor.progress = a + (b - a) / 4;
                positions.set(monitor.index, monitor.progress);
            }
            controller.cancelSwitchAnimation();
            controller.cancelSwitchAnimation();
            if (scenario === 'expired') {
                await new Promise(resolve => {
                    const id = global.stage.connect('after-paint', () => {
                        global.stage.disconnect(id);
                        resolve();
                    });
                    global.stage.queue_redraw();
                });
            }
            if (scenario === 'redirected') {
                prototype.animateSwitch = function (from, _to, _direction, complete) {
                    return original.call(this, from, 2, RIGHT, complete);
                };
            }
            animate(1, 0, scenario === 'flipped' ? RIGHT : LEFT);
            for (const monitor of controller._switchData.monitors) {
                const expected = scenario === 'duplicate cancel' ? positions.get(monitor.index)
                    : monitor.getWorkspaceProgress(global.workspace_manager.get_active_workspace());
                expect(Math.abs(monitor.progress - expected) < 0.002,
                    `Incorrect start for ${scenario} on monitor ${monitor.index}`);
                const expectedDuration = scenario === 'duplicate cancel' ? fullDuration / 2 : fullDuration;
                expect(Math.abs(monitor.get_transition('progress').get_duration() - expectedDuration) <= 2,
                    `Incorrect duration for ${scenario} on monitor ${monitor.index}`);
            }
            prototype.animateSwitch = original;
            controller.cancelSwitchAnimation();
            await wait(50);
        }
    } finally {
        prototype.animateSwitch = original;
        controller.cancelSwitchAnimation();
        buttons[0].emit('clicked', 1);
        await wait(450);
    }
}

async function checkFullscreenScroll(controller, buttons, {wait, expect}) {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    launcher.setenv('WAYLAND_DISPLAY', 'workspace-bar-test', true);
    launcher.setenv('GDK_BACKEND', 'wayland', true);
    launcher.setenv('GTK_A11Y', 'none', true);
    const script = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('game-client.js');
    const client = launcher.spawnv(['gjs', '-m', script.get_path()]);
    try {
        const fullscreen = () => global.get_window_actors().find(({meta_window: w}) =>
            w.get_pid() === Number(client.get_identifier()) && w.is_fullscreen() &&
            w.get_compositor_private()?.mapped);
        for (let i = 0; i < 100 && !fullscreen(); i++)
            await wait(50);
        const game = fullscreen()?.meta_window;
        expect(game, 'The fullscreen client did not map');
        // Let the initial map animation finish before exercising a running client.
        await wait(350);
        buttons[1].emit('clicked', 1);
        const monitors = controller._switchData.monitors;
        for (const monitor of monitors) {
            const transition = monitor.get_transition('progress');
            expect(transition.get_duration() === 360, 'Fullscreen changed the scroll duration');
            if (monitors.length > 1) {
                expect(transition.get_actor() === global.stage && transition.get_animatable() === monitor,
                    'The monitors did not share a clock with independent targets');
            }
        }
        let moving = false;
        for (let i = 0; i < 30 && !moving; i++) {
            await wait(5);
            moving = controller._switchData?.monitors.every(m =>
                m._workspaceGroups.some(g => g.get_effect('workspace-bar-motion-blur')));
        }
        expect(moving, 'The fullscreen scroll did not produce a motion trail');
        const positions = new Map();
        for (const monitor of monitors) {
            monitor.get_transition('progress').pause();
            const [a, b] = monitor.getSnapPoints();
            monitor.progress = (a + b) / 2;
        }
        await wait(80);
        // The slide covers the desktop, so leaving that out changes nothing.
        const hidden = global.window_group.get_effect('workspace-bar-hidden-desktop');
        expect(hidden, 'The desktop underneath the slide was still drawn');
        for (const {index} of monitors) {
            const {x, y, width, height} = Main.layoutManager.monitors[index];
            // Clear of the top bar's clock and a dock on its way out.
            const rect = new Mtk.Rectangle({x, y: y + Math.floor(height / 4), width, height: Math.floor(height / 2)});
            const without = (await readStage(rect)).get_pixels();
            hidden.enabled = false;
            const drawn = (await readStage(rect)).get_pixels();
            hidden.enabled = true;
            expect(without.length === drawn.length && without.every((value, i) => value === drawn[i]),
                `Leaving out the covered desktop changed monitor ${index}`);
        }
        for (const monitor of monitors) {
            const group = monitor._workspaceGroups[0];
            const [screenX] = group.get_transformed_position();
            const geometry = Main.layoutManager.monitors[monitor.index];
            const expected = monitor._container.x + group.x;
            expect(Math.abs(expected) >= geometry.width * 0.45 &&
                Math.abs(screenX - geometry.x - expected) <= 1,
            `Fullscreen content did not travel with workspace ${group.workspace.index()} (${screenX}, ${geometry.x}, ${expected})`);
            if (monitor.index === game.get_monitor()) {
                // Sample halfway across the visible portion of the actual client.
                const left = Math.max(screenX, geometry.x);
                const right = Math.min(screenX + geometry.width, geometry.x + geometry.width);
                const x = Math.floor((left + right) / 2);
                const y = Math.floor(geometry.y + geometry.height / 2);
                const pixel = (await readStage(new Mtk.Rectangle({x, y, width: 1, height: 1}))).get_pixels();
                const blue = x - screenX >= geometry.width / 2;
                expect(pixel[blue ? 2 : 1] > 150 && pixel[blue ? 1 : 2] < 110,
                    `The sliding fullscreen client lost its contents at ${x},${y}: ${pixel.slice(0, 3)}`);
            }
            positions.set(monitor.index, expected);
        }
        buttons[0].emit('clicked', 1);
        for (const monitor of controller._switchData.monitors) {
            const position = monitor._container.x + monitor._workspaceGroups[0].x;
            expect(Math.abs(position - positions.get(monitor.index)) <= 1, 'The fullscreen reversal jumped');
        }
        await wait(450);
        const tracker = controller._swipeTracker;
        tracker.emit('begin', Main.layoutManager.primaryIndex);
        tracker.emit('update', 0.25);
        await wait(20);
        for (const monitor of controller._switchData.monitors) {
            expect(Math.abs(monitor.progress - 0.25) < 0.01 &&
                monitor._workspaceGroups.some(g => g.get_effect('workspace-bar-motion-blur')),
            'The fullscreen gesture lost its travel or blur');
        }
        tracker.emit('end', 120, 0);
        for (let i = 0; i < 40 && controller._switchData; i++)
            await wait(25);
        expect(!controller._switchData, 'The fullscreen gesture did not finish');
    } finally {
        client.force_exit();
        client.wait(null);
    }
}

// Exercise real monitor groups, including the signal handlers bound by the
// swipe tracker before the extension was enabled.
async function exerciseMotion(bar, wm, mutter, {wait, expect}) {
    const preferences = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const controller = Main.wm._workspaceAnimation;
    const tracker = controller._swipeTracker;
    const manager = global.workspace_manager;
    wm.set_int('num-workspaces', 4);
    mutter.set_boolean('workspaces-only-on-primary', false);
    preferences.set_boolean('enable-animations', true);
    await wait(300);
    expect(St.Settings.get().enable_animations, 'Motion test needs animations enabled');
    const buttons = bar._box.get_children();
    expect(buttons.length === 4, 'Expected four workspaces for rapid switches');

    const highlightMatches = () => buttons.every((button, i) => {
        const selected = i === manager.get_active_workspace_index();
        return Boolean(button.child.style) === selected && Boolean(button._label.style) === selected;
    });
    const effectName = 'workspace-bar-motion-blur';
    const hasBlur = monitor => monitor._workspaceGroups.some(g => g.get_effect(effectName));
    let clickBlur = false;
    let badFrames = 0;
    const refreshRates = new Set();
    const frameId = global.stage.connect('after-paint', (_stage, view) => {
        refreshRates.add(Math.round(view.get_refresh_rate()));
        if (controller._switchData?.inProgress)
            clickBlur ||= controller._switchData.monitors.some(hasBlur);
        if (!highlightMatches())
            badFrames++;
    });
    try {
        for (const index of [3, 1, 2, 0, 3, 0]) {
            buttons[index].emit('clicked', 1);
            await wait(45);
            expect(manager.get_active_workspace_index() === index && highlightMatches(),
                `Wrong selection during a rapid switch to workspace ${index + 1}`);
        }
        await wait(500);
        expect(!controller._switchData, 'The last rapid switch did not settle');
        expect(!global.window_group.get_effect('workspace-bar-hidden-desktop'),
            'The desktop stayed hidden after a switch');
        expect(clickBlur, 'No painted click transition showed motion blur');

        // Shell destroys the old monitor groups on interruption. The new
        // groups should start where each monitor last showed workspace zero.
        const workspaceX = group => group._container.x +
            group._workspaceGroups.find(w => w.workspace.index() === 0).x;
        await checkEveryMonitorMoves(controller, buttons, {wait, expect});
        buttons[1].emit('clicked', 1);
        const outgoing = controller._switchData;
        expect(outgoing.monitors.every(({_monitor: {width}, _workspaceGroups: [a, b]}) => Math.abs(b.x - a.x) === width),
            'A gap separated the workspaces');
        const primary = outgoing.monitors.find(g => g.index === Main.layoutManager.primaryIndex);
        for (let i = 0; i < 30 && Math.abs(workspaceX(primary)) < 16; i++)
            await wait(5);
        const positions = new Map(outgoing.monitors.map(g => [g.index, workspaceX(g)]));
        expect(Math.abs(positions.get(primary.index)) >= 16, 'The outbound slide did not move');
        buttons[0].emit('clicked', 1);
        const returning = controller._switchData;
        expect(returning && returning !== outgoing, 'A reversal did not create a return slide');
        for (const group of returning.monitors)
            expect(Math.abs(workspaceX(group) - positions.get(group.index)) <= 1,
                'Reversing jumped to the far end of the slide');
        await wait(450);
        expect(!controller._switchData && highlightMatches(), 'The reverse switch did not settle');
        await checkInterruptedScenes(controller, buttons, {wait, expect});

        const active = manager.get_active_workspace();
        manager.reorder_workspace(active, 1);
        expect(manager.get_active_workspace_index() === 1 && highlightMatches(),
            'Reordering the active workspace left the wrong name selected');
        manager.reorder_workspace(active, 0);

        tracker.emit('begin', Main.layoutManager.primaryIndex);
        const monitors = controller._switchData.monitors;
        let blurType;
        for (let step = 1; step <= 24; step++) {
            tracker.emit('update', step / 32);
            await wait(20);
            if (!blurType && monitors.every(hasBlur))
                blurType = monitors[0]._workspaceGroups.find(g => g.get_effect(effectName)).get_effect(effectName).constructor;
        }
        expect(blurType, 'A moving swipe did not blur each participating monitor');
        expect(monitors.every(m => m._workspaceGroups.filter(g => g.get_effect(effectName)).length <= 2),
            'The slide allocated effects for offscreen workspaces');
        await wait(250);
        expect(!monitors.some(hasBlur), 'A stationary swipe stayed blurred');
        tracker.emit('end', 120, 0);
        await wait(400);
        expect(!controller._switchData && manager.get_active_workspace_index() === 0,
            'A cancelled swipe changed the active workspace');
        await checkTrailPixels(blurType, {wait, expect});
        expect(refreshRates.has(144), 'The 144 Hz monitor did not paint a frame');
        if (monitors.length > 1)
            expect(refreshRates.has(60), 'The 60 Hz monitor did not paint a frame');
        expect(badFrames === 0, `Highlight disagreed with selection in ${badFrames} painted frames`);
        await checkFullscreenScroll(controller, buttons, {wait, expect});
    } finally {
        global.stage.disconnect(frameId);
        preferences.set_boolean('enable-animations', false);
    }
}

export async function exercise(extension, {wait, expect, phase}) {
    expect(!St.Settings.get().enable_animations, 'Expected reduced motion for immediate switches');
    const mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
    const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
    mutter.set_boolean('dynamic-workspaces', false);
    wm.set_int('num-workspaces', 2);
    wm.set_strv('workspace-names', [phase === 'initial' ? 'Runtime One' : 'Runtime Again', 'Runtime Two']);
    await wait(300);
    const bar = Main.panel.statusArea[extension.uuid];
    expect(bar === extension._bar && bar.get_parent(), 'The workspace bar was not attached to the panel');
    expect(!Main.panel.statusArea.activities?.visible, 'Activities remained visible beside the workspace bar');
    for (let i = 0; i < 50; i++) {
        const label = bar._box.get_children()[0]?._label.text;
        if (label === (phase === 'initial' ? 'Runtime One' : 'Runtime Again'))
            break;
        await wait(100);
    }
    const buttons = bar._box.get_children();
    expect(buttons.length === 2, `Expected two real workspace buttons, got ${buttons.length}`);
    expect(buttons[0]._label.text === (phase === 'initial' ? 'Runtime One' : 'Runtime Again'), `A real workspace-name change did not reach the label (${phase}, ${buttons[0]._label.text}, ${JSON.stringify(wm.get_strv('workspace-names'))})`);
    buttons[1].emit('clicked', 1);
    await wait(300);
    expect(global.workspace_manager.get_active_workspace_index() === 1, 'Clicking the second workspace button did not switch workspaces');
    buttons[0].emit('clicked', 1);
    await wait(300);
    expect(global.workspace_manager.get_active_workspace_index() === 0, 'Clicking the first workspace button did not switch back');
    if (phase === 'initial')
        await exerciseMotion(bar, wm, mutter, {wait, expect});
}

export async function disabled({expect, activitiesWasVisible}) {
    expect(Main.panel.statusArea.activities?.visible === activitiesWasVisible, 'Disabling did not restore Activities');
}
