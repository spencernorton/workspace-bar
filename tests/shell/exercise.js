import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Paint one white pixel against black with the effect used by a real swipe.
// Point sampling would split it into separate, disconnected copies.
async function checkTrailPixels(Effect, {wait, expect}) {
    const card = new St.Widget({
        x: 100, y: 120, width: 64, height: 16, style: 'background-color: black;',
    });
    card.add_child(new St.Widget({x: 32, width: 1, height: 16, style: 'background-color: white;'}));
    Main.uiGroup.add_child(card);
    try {
        const effect = new Effect();
        card.add_effect(effect);
        await wait(30);
        for (const direction of [-1, 1, 0]) {
            effect.setTrail(direction * 9, 0);
            const [x, y] = card.get_transformed_position();
            const rect = new Mtk.Rectangle({x: Math.round(x) + 16, y: Math.round(y) + 8, width: 32, height: 1});
            const content = global.stage.paint_to_content(rect, 1, null, Clutter.PaintFlag.NO_CURSORS);
            const stream = Gio.MemoryOutputStream.new_resizable();
            const pixbuf = await Shell.Screenshot.composite_to_stream(
                content.get_texture(), 0, 0, 32, 1, 1, null, 0, 0, 1, stream);
            stream.close(null);
            const pixels = pixbuf.get_pixels();
            const samples = Array.from({length: 32}, (_, x) => pixels[x * pixbuf.get_n_channels()]);
            const lit = samples.map((v, x) => v > 1 ? x : -1).filter(x => x >= 0);
            if (direction === 0) {
                expect(lit.length === 1 && lit[0] === 16, 'A stationary line was blurred');
                continue;
            }
            expect(lit.length >= 4 && lit.at(-1) - lit[0] + 1 === lit.length,
                `Unexpected trail at ${direction} (${lit.join(', ')})`);
            expect((direction < 0 ? lit[0] : lit.at(-1)) === 16,
                'The trail extended ahead of the moving line');
        }
    } finally {
        card.destroy();
    }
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

// Keep a real fullscreen client on workspace zero. Paint two solid cards in
// the temporary GNOME groups to catch holes, overlaps and a hard shadow edge.
async function checkGameReveal(controller, buttons, {wait, expect}) {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    launcher.setenv('WAYLAND_DISPLAY', 'workspace-bar-test', true);
    launcher.setenv('GDK_BACKEND', 'wayland', true);
    launcher.setenv('GTK_A11Y', 'none', true);
    const script = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('game-client.js');
    const client = launcher.spawnv(['gjs', '-m', script.get_path()]);
    try {
        const fullscreen = () => global.get_window_actors().some(({meta_window: w}) =>
            w.get_pid() === Number(client.get_identifier()) && w.is_fullscreen() &&
            w.get_compositor_private()?.mapped);
        for (let i = 0; i < 100 && !fullscreen(); i++)
            await wait(50);
        expect(fullscreen(), 'The fullscreen client did not map');
        // Let the initial map animation finish before exercising a running client.
        await wait(350);
        buttons[1].emit('clicked', 1);
        const monitors = controller._switchData.monitors;
        const positions = new Map();
        for (const monitor of monitors) {
            expect(monitor._container.get_parent() === monitor, 'The game scene used a blur viewport');
            const transition = monitor.get_transition('progress');
            if (monitors.length > 1) {
                expect(transition.get_actor() === global.stage && transition.get_animatable() === monitor,
                    'The game views did not share a clock with independent targets');
            }
            transition.pause();
            const [a, b] = monitor.getSnapPoints();
            monitor.progress = (a + b) / 2;
            const {width, height} = Main.layoutManager.monitors[monitor.index];
            for (const [i, group] of monitor._workspaceGroups.entries()) {
                group.add_child(new St.Widget({
                    width, height, style: `background-color: ${i ? 'blue' : 'red'};`,
                }));
            }
            const first = monitor._workspaceGroups[0];
            const position = first.x + first.translation_x + monitor._container.x;
            expect(Math.abs(position) <= 32, 'Game content moved too far at the midpoint');
            positions.set(monitor.index, position);
        }
        await wait(60);
        for (const monitor of monitors) {
            const {x, y, width, height} = Main.layoutManager.monitors[monitor.index];
            const rect = new Mtk.Rectangle({x, y: y + Math.floor(height / 2), width, height: 1});
            const texture = global.stage.paint_to_content(rect, 1, null, Clutter.PaintFlag.NO_CURSORS).get_texture();
            const stream = Gio.MemoryOutputStream.new_resizable();
            const pixbuf = await Shell.Screenshot.composite_to_stream(texture, 0, 0, width, 1, 1, null, 0, 0, 1, stream);
            stream.close(null);
            const pixels = pixbuf.get_pixels();
            const stride = pixbuf.get_n_channels();
            const split = Math.round(width / 2);
            for (let col = 0; col < width; col++) {
                const offset = col * stride;
                const channel = col < split ? 0 : 2;
                expect(pixels[offset + channel] > 150 && pixels[offset + 2 - channel] < 40,
                    `Unexpected reveal pixel on monitor ${monitor.index} at ${col}`);
            }
            expect(pixels[(split + 30) * stride + 2] > pixels[(split + 1) * stride + 2] + 10,
                'The reveal edge did not feather into the destination');
        }
        buttons[0].emit('clicked', 1);
        for (const monitor of controller._switchData.monitors) {
            const group = monitor._workspaceGroups[0];
            const position = group.x + group.translation_x + monitor._container.x;
            expect(Math.abs(position - positions.get(monitor.index)) <= 1, 'The game reveal jumped on reversal');
        }
        await wait(350);
        const tracker = controller._swipeTracker;
        tracker.emit('begin', Main.layoutManager.primaryIndex);
        tracker.emit('update', 0.25);
        for (const monitor of controller._switchData.monitors) {
            expect(monitor._container.get_parent() === monitor &&
                monitor._workspaceGroups.every(g => !g.translation_x && !g['has-clip']),
            'A game gesture changed the native slide');
        }
        tracker.emit('end', 120, 0);
        for (let i = 0; i < 40 && controller._switchData; i++)
            await wait(25);
        expect(!controller._switchData, 'The game gesture did not finish before closing the client');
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
    const hasBlur = monitor => monitor._container.get_parent().get_effect(effectName) !== null;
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
        expect(clickBlur, 'No painted click transition showed motion blur');

        // Shell destroys the old monitor groups on interruption. The new
        // groups should start where each monitor last showed workspace zero.
        const workspaceX = group => group._container.x +
            group._workspaceGroups.find(w => w.workspace.index() === 0).x;
        buttons[1].emit('clicked', 1);
        const outgoing = controller._switchData;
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
        for (const monitor of monitors) {
            const viewport = monitor._container.get_parent();
            const {width, height} = Main.layoutManager.monitors[monitor.index];
            const coversMonitor = viewport.width === width && viewport.height === height;
            expect(viewport.get_parent() === monitor && viewport.clip_to_allocation && coversMonitor,
                'Expected the slide to be clipped to the monitor');
        }
        let blurType;
        for (let step = 1; step <= 24; step++) {
            tracker.emit('update', step / 32);
            await wait(20);
            if (!blurType && monitors.every(hasBlur))
                blurType = monitors[0]._container.get_parent().get_effect(effectName).constructor;
        }
        expect(blurType, 'A moving swipe did not blur each participating monitor');
        expect(monitors.every(m => m._workspaceGroups.every(g => g.get_effect(effectName) === null)),
            'A workspace was captured separately from its monitor');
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
        await checkGameReveal(controller, buttons, {wait, expect});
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
