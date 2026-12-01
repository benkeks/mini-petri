# Design notes

Detailed gameplay rules and implementation decisions behind Mini Petri.
The [README](../README.md) gives a quick introduction; the [development notes](DEVELOPMENT.md) cover setup and technical details.

## Reading the map

| Game | Petri net |
| --- | --- |
| circles | places |
| bars | transitions |
| lines with arrowheads | arcs; the line color is the token color it moves (black = any color), the number of arrowheads its weight |
| colored boxes | colored tokens, called deliveries in the game; the boxes in a place are its marking |
| tapping a bar | firing an enabled transition |
| colored bars that fill up | source transitions firing on a timer |
| goals | sink transitions with a target number of matching firings |
| room in a circle | place capacity |
| boxes behind a source | a bounded number of firings |
| building, connecting and removing | editing the net's structure while it runs |

Groups of empty boxes beside a goal show the tokens needed for each remaining firing; a completed matching firing removes a group.
Completed goals are checked off and disappear.

## Net model
- A place's marking is an ordered list of colors (arrival order).
- An arc is `{ color?, count? }`.
  No color means "any" (drawn in ink/black); `count` defaults to 1.
- "Any" input arcs take the oldest tokens of their place; colored input arcs are bound first.
  "Any" output arcs pass on the colors taken by the transition's "any" inputs, so a transition's any-outputs may not exceed its any-inputs (checked when the net is built).
  A transition explicitly marked `copyInputColor` is the exception: it adds a copy of the first any-color input to its outputs.
  The generic 2-to-3 kit preserves both input colors and duplicates the oldest input.
- Places have a capacity (`DEFAULT_CAPACITY = 7`).
  A transition is disabled if firing it would push an output place's occupancy (settled tokens + tokens committed to it + net change) above capacity.
  Game levels use capacities 1, 7 and 19; other capacities are rejected because they do not have a matching visual size.
- Transition kinds: `normal` (fired by the player, optionally on an auto-fire interval), `source` (no inputs, fires on a timer that the level's `ramp` speeds up), `sink` (no outputs, auto-fires).
- `supply` bounds the remaining firings of a transition (used for sources); at 0 it is disabled.
- Open ports (`Transition.open`) are arcs without a place yet: `{ dir, color?, count? }`.
  A transition with open ports is disabled; `Net.connect` turns a port into an arc.
  Open ports count as their future arcs for the any-in/any-out check.

## Removal and ghosts
- Removing marks an arc, place or transition as a `ghost`; `inputs`/`outputs` and enabling ignore ghosts.
- The remove tool cannot remove source or sink transitions, though their arcs may still be removed.
  The first main source's large output place and its original source arc are indestructible; the place's other connections can still be rewired.
- Ghosting an arc gives its (live) transition the arc back as an open port, so it is disabled until reconnected.
  Ghosting a transition ghosts its arcs; ghosting a place drops its marking and ghosts its arcs.
- Tokens already moving on ghost arcs finish their trip and firings in progress complete; output tokens arriving at a ghost place are dropped.
- `Simulation.step` garbage-collects ghosts: arcs with no tokens in flight and no pending firing outputs, then transitions with no firings and no arcs, then places with no arcs.
- Resolved goal sinks are still removed at once with `Simulation.removeTransition`.
- Exhausted sources show the same check mark and fade as resolved goals, then become ghosts so their outgoing tokens can finish before the source and its arcs are collected.
  Source exhaustion does not count towards level completion.
- Deleting a finite source's connected output place returns matching settled tokens as complete emissions, capped at its initial firing supply.
  In-flight tokens, ghost connections and outputs shared with another place are not returned; a settled token can be returned only once.
  Returning tokens can revive a still-live exhausted source and restart its idle countdown, but never pays another exhaustion reward.
  Returned tokens do not also earn deletion coins; other settled tokens keep their usual coin refund.
- An unconnected capacity-1 place is ghosted after 30 seconds without a tap or token arrival.
  Connecting it clears the idle timer; disconnecting it starts a fresh timer.
  Larger places never expire, and in-flight tokens on ghost arcs finish as usual.

## Building and upgrades
- `Level.tools` declares which actions a level offers; places are built from selected loose ends rather than a separate toolbar tool.
- The buildable plane is unbounded; new nodes must be within a live node's build range and keep `CLEARANCE` (16) between node footprints (places reserve 48 for their largest size, transitions 36).
  Transitions and capacity-1 places have the base `BUILD_RANGE` of 220.
  Each place capacity level adds one fifth of that base: capacity 7 reaches 264, and capacity 19 reaches 308, including pre-upgraded starting places.
  Capacity upgrades immediately update placement rules, the range overlay and camera bounds.
  With the capacity tool selected, hovering or holding a place previews the connection ranges of every higher capacity level (360 and 420 at level 1, or 420 at level 2).
  Hovering a place in transition-build or capacity-upgrade mode also shows its current connection range as a thicker, darker ring; future upgrade rings are thinner and lighter, with no text labels.
  A held capacity upgrade commits only on release over the same place; dragging off or cancelling aborts without spending.
- Arc reach is determined by the connected place's capacity level: 300, 360 or 420 units between centers, increasing by one fifth of the original 300-unit range per level.
  Wiring works identically when selecting either endpoint; newly built one-token places retain the 300-unit limit.
  Only selected places display their upgraded reach.
  Selected transitions and new transition previews show the primary 300-unit ring, but upgraded places beyond it remain highlighted and connectible.
  Existing level arcs are unchanged.
- Built transitions come from kits (`{ id, ports }`) and start with all ports open; built ids are fresh (`p1`, `t1`, `c1`, …).
- Upgrades: auto (manual `normal` transition gets a 4 s interval; later upgrades multiply the interval by 0.6, down to 0.6 s), capacity (next of 1, 7 and 19).
  A place cannot be upgraded if the larger footprint would overlap another node.
  In endless and survival runs, the capacity toolbar button and capacity rewards unlock at completed epoch 10; fixed levels retain their declared tools.
- Each run starts with 40 coins. Paid upgrades share a price starting at 5; each successful paid upgrade increases the next price by 1 for the rest of the run.
  Free upgrades, failed checks and removal do not change that price.
  Exhausting a finite source awards 5 once per source, and removing a place awards one per settled token not returned to a source.
  Removing a node refunds half of its total purchased upgrade costs, rounded to the nearest integer; existing upgrades and swallowed incoming tokens do not count.
  Ordinary node construction and connections are free; limited transition kits charge their displayed price when successfully built.
  An otherwise valid paid action that fails for insufficient coins briefly shakes the coin counter and its circle, without shaking the heart; feasibility and hover checks remain silent.
  A special kit can also convert an existing normal transition for the same stock and coin cost, preserving its identity, location, firing interval, timer and upgrade history.
  Conversion requires no more live incoming or outgoing arcs than the kit has ports in that direction; missing ports become open connectors.
  Existing arc endpoints are retained, matching colors are preferred, and weights/colors are changed to the kit's rules.
  Already committed firings finish with their original concrete tokens; only subsequent firings use the new functionality.
  Sources, sinks, incompatible connections, unavailable kits and transitions already matching the kit cannot be converted.
- When a resolved sink disappears, two distinct randomly selected powerups appear at its position for 120 seconds.
  Collecting one discards the other. The available rewards and their unlocks are listed in [Epoch progression](#epoch-progression).
  An uncollected offer awards one coin at its position when its timer expires, once rather than once per choice.
  Free upgrades stack on the existing upgrade tool and are consumed before paid uses; limited kits stack in separate toolbar buttons.
  Free upgrades do not contribute to removal refunds. Invalid or unaffordable actions consume neither stock nor coins.
- All `Game` actions take `apply = false` to only check feasibility; the view uses this to highlight targets.

## Input
- `NetView.pick` maps a world point to the topmost live object: plug, transition, place, arc (with a screen-space tolerance), else empty space.
- `Controller` dispatches taps by brush: fire (default), kit, remove, auto, capacity.
  Tapping the selected toolbar tool again or pressing Escape returns to firing.
  Plugs can be picked with any brush, switching to the firing brush; the next tap on a place connects them.
  Tapping empty space with a plug selected builds and connects a capacity-1 place, subject to the place tool and ordinary placement rules.
  Tapping a connector while a plug is selected creates a nearby capacity-1 place connecting both ports, or just that port when tapped again.
  Touch creation from a selected plug requires either 40 screen pixels from its selection tap or 250 ms since selection, preventing accidental rapid nearby creation.
  This also protects automatically selected remaining plugs; mouse taps and connections to existing places are unchanged.
  Eligible transition bodies are highlighted too; tapping one chooses its first connectible input, then output, for the new place.
  Placement checks both endpoints' reach and all build and clearance constraints before changing the net; a blocked action gives denial feedback and preserves the selection.
  In firing mode, tapping a place first and then a plug connects them in the other order.
  Tapping a transition instead connects the selected place to its first eligible input port, then its first eligible output port; an explicitly tapped plug still takes precedence.
  Tapping empty space with a place selected builds an available one-to-one relay with its input connected, then selects its output.
  This ordinary relay has no redundant toolbar button; other transition kits retain theirs.
  After building a transition its first plug is selected, and after each connection the next one, so wiring is a sequence of taps on places.
  Build and upgrade brushes revert to firing after a successful action; deletion stays active after removals, and failed actions retain the selected tool for retrying.
  Holding Shift on desktop keeps a used build or upgrade brush selected until its free charges run out, and completing a transition with a place selects that place for the next connected transition.
  Shift also preserves the build selection on invalid clicks; releasing Shift restores the usual one-shot behavior.
  Buying a life also returns to firing after success.
  Special-transition brushes highlight compatible normal transitions and convert them when tapped, selecting any new open ports for wiring.
- Denied taps shake the node, or show a ripple on empty space; failed builds use a grayish brown rather than delivery red.
  Failed builds temporarily replace enabled tool help with the reason, such as clearance, building range, connection reach or insufficient coins.
  The reason expires after ten real seconds or any tool selection; normal epoch-based help suppression still applies.
- Builds preview on mouse/touch down without spending coins, consuming kits or mutating the net.
  Dragging adjusts the preview; release revalidates the final position and only then commits.
  Connector bridges preview the same exact place position used on release.
  Node previews include each colored, weighted connector and the octilinear arcs to the proposed place or relay.
  Preview and committed nodes share bar orientation, connector spacing and arc-routing logic.
  Blocked preview arcs and connectors blink between the warning color and their intended color.
  Connecting existing nodes previews the actual colored, weighted arc clipped to the existing place's outline, in either selection order.
  Deletions preview the original pressed target and commit only when released on that same live removable target; dragging off aborts.
  Releasing outside the play area, Escape, pointer cancellation, lost capture, or beginning a pinch cancels an edit.
  Selecting the wiring origin's body again cancels; releasing beyond 150% of the origin's connection range, or beyond 150% of every live node's build range for a kit, also cancels unless the target is otherwise connectible or convertible.
  Open connectors have an enlarged screen-space hit area without covering node bodies.
  Removal targets use orange outlines against a darker deletion-mode background.
- Background drags pan unless an edit is being previewed; ordinary taps require release without a drag or pinch.
  In the default tool, dragging from an open connector or place starts wiring immediately and commits at the released endpoint; dragging from a connector also starts wiring in deletion mode and switches to the default tool.
  Dropping in empty space builds a connected place or relay; a press and release on the starting endpoint still selects it for two-tap wiring.
  Touch-created places retain the 250 ms or 40-screen-pixel creation guard, measured from the initial press for a drag.
  Empty-space drags still pan in deletion mode; pressing a removable target instead previews that deletion.
  Wheel and two-pointer pinch gestures zoom around the pointer or pinch midpoint.
  Zoom-out reaches one quarter of the initial framing scale without changing the starting view.
- The world renders across the screen; compact HUD backplates protect text and controls, and those areas do not pass taps through to the net.
  The bouncing delivery-color indicators have no background box but retain their HUD interaction area.
  Mouse hover highlights actionable targets and changes the cursor; empty draggable space uses a grab cursor.
- The camera center stays within the live nodes' bounds expanded by each node's build range.
  Selecting construction tools, places or connectors never automatically scrolls the camera.
  HUD reflows, including tooltip appearance and disappearance, preserve the current screen-space camera transform.
  Tooltips overlay the world rather than changing the camera's reserved viewport; actual screen resizes still reframe normally.

## Continuous-time firing semantics
- Firing is atomic: input tokens are removed and output tokens are committed to their target places at the moment of firing.
- Automatic transitions whose timers are ready are shuffled each step before firing, so competitors do not always favor insertion order.
- The animation has two phases: the consumed tokens travel into the transition; only when all of them have arrived do the produced tokens leave (overshoot time carries over, so timing is frame-rate independent).
- Output tokens join the target marking, and can enable further transitions, only on arrival, but they count towards the target's capacity immediately.
- Travel time is the arc's octilinear route length (see below) divided by `tokenSpeed` (230 units/s).
- `Simulation.removeTransition` removes a transition at once: it drops its arcs, the tokens travelling on them, its pending firings and its timer.

## Goals
- A goal is `{ sinkId, color, count }`.
  Its count is the number of matching firings, not the number of tokens, and a firing counts once all its consumed tokens arrive at the sink.
- Consumed colors reserve one firing per matching goal at firing time; once a sink's goals are fully reserved it is disabled, so it never over-consumes.
  Wrong-colored tokens taken through an any-arc are wasted.
- A sink whose goals are met is marked resolved, shown with a check mark, and removed from the net (with its arcs) after `RESOLVED_LINGER` (1.2 s).
  Tutorial levels complete when all goal sinks are resolved; `Game.step` and `playerFire` then do nothing (the game is frozen behind the win popup).

## Endless mode
- The app opens survival mode using the endless map and progression, regardless of the URL hash.
  The level definitions and completion rules remain available for future tutorials or quizzes.
- Each game owns its goal list and score, so spawned goals and deliveries do not leak across restarts.
  The score increases by one per completed sink firing that delivers to a matching goal, and resolving every current goal does not end the game.
  The HUD displays this count as deliveries with colored boxes: blue initially, red at epoch 6, green at 40 and yellow at 100.
  Its score and endless-mode gain use fixed-width digits, so their labels and boxes shift only when the number of digits changes.
  Each box jumps when a delivery of its color increases the count, including simultaneous multicolor deliveries.
  The HUD shows the number of completed spawn epochs.
  Pausing freezes simulation time and player actions, dims the screen, and shows a centered end-pause button; tapping the backdrop also resumes.
- Tapping the delivery count opens a statistics screen and pauses the run, restoring the previous pause state on close.
  At survival's end the result appears first and offers a button for statistics; closing statistics returns to the result.
  It plots cumulative scored deliveries by color, deliveries per minute, and deliveries alive at ten-second simulation-time samples.
  Each scored firing contributes a total of one delivery, divided among its matching colors in proportion to their input token counts.
  The on-the-way plot shows live deliveries by color without cumulative creation-total curves.
  Alive counts include settled deliveries, output deliveries in flight, and all inputs of a firing until its outputs begin, without counting committed outputs early.
  Charts mark the time of endless continuation with a black vertical line, sink creation with small colored transition-shaped marks just below the plot, and sink starvation with larger overlapping colored crosses below those marks.
  The charts share a time axis and scroll position, with roughly one hour fitting in a normal desktop viewport, and can be dragged with the mouse or scrolled normally; continuation preserves the history and restart starts a new one.
- A blue source (unlimited until epoch 2000), a capacity-19 source place, a capacity-7 destination, a manually fired color-preserving relay and a five-token blue sink form the initial network.
  Endless mode offers the relay kit initially; additional colored transition kits unlock over time.
- Epoch progression and spawning rules are detailed below.
- A sink's countdown starts after 180 seconds and expires 60 seconds later; yellow sinks instead have 360 seconds of grace and a 120-second countdown.
  Every token arriving during a finite sink's countdown extends its deadline by ten seconds.
  Each input reaching an infinite sink resets its deadline to 150 seconds after that arrival, hiding warnings until the final countdown begins again.
  A spawned source's countdown starts after 240 seconds without an emission and expires 60 seconds later; emission resets the entire timer.
  The initial blue source has no countdown.
  Timed-out transitions are disabled, crossed out, and removed after the same linger as completed goals; source tokens already in flight finish traveling.
  Arrivals are processed before timeouts and automatic firing, and late sink arrivals cannot avert expiry or score.

## Survival mode
- Each new run starts with 10 lives.
  Each sink timeout costs one life, even if partially filled; source timeouts and completed sinks do not cost lives.
  Losing the last life freezes the run and shows its score with restart and endless-continuation buttons.
  Restart creates a new survival run; endless continuation preserves the map, score, time, coins, inventory, progression and in-flight tokens, but removes life limits.
  On continuation, the HUD retains the attained survival delivery count and epoch as the main numbers, followed by bracketed gains since switching (for example, `100 DELIVERIES [25]` and `EPOCH 50 [2]`).
  Internal score and epoch totals continue advancing normally, including powerup and spawn unlocks; restarting clears the survival snapshot.
- The `SKIP TO ENDLESS` button next to restart asks for confirmation before ending survival.
  Portrait screens shorten its label to `ENDLESS`.
  Pause, endless, restart and About form a horizontal row in landscape and a vertical stack in portrait, always against the right screen edge.
  The group is top-aligned with the score when space permits, or sits below the score metadata to avoid overlap.
  Subtle rounded boxes share the controls' clickable bounds.
  Likely smartphones (mobile user agent, or a small coarse-pointer touch screen) also show a fullscreen toggle before pause.
  In mobile portrait mode, pause, endless, restart and About collapse into a hamburger menu at the upper right.
  A separate rectangle-corner fullscreen icon sits immediately to its left and reflects enter/exit fullscreen state.
  The menu closes after an action, an outside tap or Escape, and when leaving portrait mode; opening it does not pause gameplay.
  Outside taps dismiss it without acting on the network behind it.
  Its label follows native fullscreen state; unavailable or denied fullscreen requests show a temporary HUD notice.
  Both confirmations and the About dialog pause the game while open, and closing or cancellation restores its prior pause state.
  About shows the current package version, author, source link, contact information and tester acknowledgments.
  The confirmations, About dialog and statistics screen animate in and out with a fading backdrop.
  Tapping outside a dismissible dialog closes it without activating the underlying game; the survival result itself remains open.
- Coins appear inside an orange coin circle next to the survival heart and life count.
  Each counter hops on gains and tilts briefly on losses.
  Portrait screens center the counters below the toolbar; landscape screens bottom-align counters and tools in adjacent areas.
  Endless mode keeps the heart with an infinity counter.
  Each lost life animates a heart from the HUD to the timed-out sink, including the final life while the failure popup is open.
  In survival mode, each sink in countdown adds a small exclamation mark beside the heart, striped in all its required token colors.
  Clicking it cancels the current build selection and smoothly scrolls the camera to that sink in 0.3 seconds; the final-life sink receives a slower 0.65-second scroll on game over.
  Camera scrolling continues while gameplay is frozen; manual pan or zoom interrupts it.
  Warnings jump during the last 15 seconds, stopping if a delivery extends the deadline out of that window.
  Resolved or expired sinks lose their warnings.
  Warning rows wrap and reserve HUD space without overlapping the toolbar.
  The heart toolbar button buys a life immediately for 50 coins initially, increasing by 10 per successful purchase.
  It appears after the first life loss and remains present even after recovering to the life cap, until survival ends.
  Lives are capped at 10; unaffordable purchases and purchases at the cap do nothing and do not increase the price.
- From completed epoch 50, survival reward selections have a 2% chance of containing one heart, doubled to 4% at 3 lives or fewer.
  Hearts are offered only below the life cap and add one life immediately when collected.
  A heart cannot be collected at the cap; its other option remains available.
  A heart already on the map when switching to endless gives 5 coins instead, so both choices remain useful.

## Epoch progression

The initial sink exists before the first epoch.
Private progress gains 6 units per emitted source token and 1 per completed sink delivery, in addition to time-based progress.
Time-based progress is 15 units per simulation second with no sinks with open demand, 6 with one, 2 with two, and 1 with three or more.
Count distinct live, non-ghost, non-failed, non-resolved sinks with demand left to reserve; a multicolor sink counts once.
Already committed deliveries cover demand even while travelling; infinite sinks always have open demand.
A sink firing counts as one delivery for epoch progress regardless of how many tokens or colors it consumes; unmatched or failed deliveries do not contribute.
Every 60 units creates one new goal epoch; if placement fails, it retries rather than advancing.
Late epochs can create several sinks for the same 60 progress units; a retry keeps already-created sinks rather than duplicating them.
New transitions have open colored ports, use normal clearance, and favor positions near the starting source, with an outer-edge fallback.
The single-color percentages below describe the ordinary color pool; unlocked pair and quadruple chances are checked first and replace that ordinary choice.
Milestone infinite sinks take the first ordinary spawn slot of their exact epoch rather than adding an extra sink.

| Spawned epoch | Goal and source changes |
| --- | --- |
| 1–5 | Blue sink, requiring 5 tokens, one per firing. |
| 6 | Red sink and paired red source, each with 5 tokens. |
| 7–39 | Each epoch is 50% blue sink, 50% red sink with paired source. |
| 11 onward | Red endpoints are at least 250 units from existing nodes and 330 units apart instead of 219; the sink is 330 units from its anchor. Room is reserved for intermediate connections. |
| 21 onward | Red source and sink counts are sampled from 5 (75%), 10 (15%), or 15 (10%), subject to supply balancing. |
| 25–50 | Each blue sink has a 25% chance of consuming 2 tokens per firing; otherwise it consumes 1. |
| 40–99 | Each epoch is 45% blue, 45% red, or 10% green. Green sinks require 5 tokens and have no source. |
| 51 onward | Each blue sink has a 10% chance of consuming 3 tokens per firing, a 15% chance of consuming 2, and otherwise consumes 1. |
| 75 onward | Red sinks alternate between paired and source-free, starting with a paired sink. Paired sources reserve at least 5 tokens for the next source-free sink; sink demands and source supplies remain 5, 10, or 15. |
| 100 onward | Each epoch is 40% blue, 40% red, 10% green, or 10% yellow. Yellow sinks have no source, require 10, 20, or 30 tokens with equal probability, and have twice the normal grace and countdown. |
| 125 onward | New single-color blue and green sinks require twice as many tokens, without changing their input weights or existing sinks. |
| 175 onward | A 10% chance of a blue-red sink requiring 5 pairs, one blue and one red token per firing, without a paired source. |
| 250 onward | A separate 10% chance of a yellow-green sink requiring 5 pairs, without a paired source. |
| 350 onward | A separate 5% chance of a four-color sink requiring 5 blue-red-green-yellow quadruples. |
| 450 onward | Blue-red demands become 5 (75%), 10 (15%), or 15 (10%) pairs. |
| 550 onward | Four-color sinks require 10 or 15 quadruples with equal probability, never 5. |
| Exactly 300 | One infinite blue sink inside the central 30% of the map extent on both axes. |
| Exactly 400 | One infinite red sink inside the central 50%, at least 300 units from where the infinite blue sink appeared. |
| Exactly 500 | One infinite green sink inside the central 65%. |
| Exactly 600 | One infinite yellow sink inside the central 75%. |
| 625 onward | No new red sources; ordinary red sinks still appear and require 5, 10 or 15 tokens without the earlier supply-balance cap. Existing red sources are unchanged. |
| Exactly 725 | One infinite red-blue pair sink anywhere within the map extent. |
| Exactly 850 | One infinite yellow-green pair sink anywhere within the map extent. |
| Exactly 1000 | One infinite four-color sink anywhere within the map extent. |
| 1000–1249 | Epochs divisible by 3 create 2 sinks; other epochs create 1. |
| 1250–1499 | Even epochs create 2 sinks; odd epochs create 1, replacing the rule of thirds. |
| 1500–1749 | Every epoch creates 2 sinks. |
| 1750 onward | Every epoch creates 3 sinks. |
| Exactly 2000 | The starting blue source becomes finite with 50 remaining firings and shows a warning until exhausted. Its original position remains the spawn anchor after it disappears. |

Before epoch 125, blue sinks require 5 firings; from epoch 125 they require 10.
Each firing consumes the number of tokens specified by its input weight, so a two-token input with 5 demand consumes 10 tokens in total.
When loading older saves, active weighted blue sinks and their in-flight reservations are converted from token counts to firing counts; already awarded scores remain unchanged.
Through epoch 624, ordinary red counts are adjusted so cumulative paired source supply covers ordinary red sink demand, including alternating source-free red sinks.
Composite and infinite sinks are not part of that supply guarantee.
At epoch 350 and later, the selection weights are 5% quadruples, 10% yellow-green pairs, 10% blue-red pairs, and 75% ordinary single-color choices.

Each colored input of a composite sink can be wired to the same place or to a separate place.
All required colors are consumed atomically; each completed matching firing scores one delivery, and a finite sink leaves after its requested number of complete firings.
Each remaining firing is shown as one group of mostly overlapping boxes, one for each required token in its required color.
Infinite sinks show a colored group and an infinity marker in the required color or overlapping colors, keep accepting and scoring complete firings, and never resolve into powerup offers.
They retain normal starvation, countdown, deadline-extension and life-loss rules; a starved milestone sink is not respawned.
Any sink containing yellow uses double grace and countdown.

For milestone placement, map extent is the bounding rectangle of live nodes together with the initial level rectangle, in the current orientation.
The specified central fraction is applied independently to width and height; clearance still applies, but placement need not lie within an existing node's build radius.
Spawn placement prefers positions away from existing rendered arcs, but can accept overlap when clear positions are unavailable.
The blue milestone's original position is remembered across orientation changes and after its death for the red milestone's exclusion distance.

### Powerup unlocks

These are available after the stated number of epochs have completed. A kit's price is paid when it is built, not when it is collected.
Below 50 coins, each unlocked coin reward has base selection weight 3 instead of 1, for both choices without duplicates.
At 50 coins or more, ordinary non-heart rewards have equal base weights; survival heart probabilities are unchanged.
From epoch 500, bombs have base selection weight 0.33, making them occasional offers.
Each transition kit's weight is multiplied by 0.66 when more than 7 copies are stocked, again above 15, and again above 25, giving weights of 1, 0.66, 0.4356 or 0.287496.
Only unused inventory counts; coins and place/time upgrades are never penalized for stock.
While a live, non-failed, non-resolved green sink exists and the blue→green kit has never been collected, every new offer includes that kit, even before its normal unlock.
The other choice remains weighted normally and may still be a survival heart; seeing or declining a kit does not count as collecting it.
The inventory retains a zero-count entry after a kit is spent, preserving collection history in existing saves.
At completed epoch 250, red→blue+green replaces red→green in new offers, retaining the 5-coin build price.
At completed epoch 300, 50-coin rewards replace 10-coin rewards in new offers.
Previously owned kits and already spawned offers remain unchanged.
The table is checked against the powerup definitions by the tests.

| Completed epochs | ID | Reward | Placement cost |
| --- | --- | --- | --- |
| 0 | `coins5` | 5 coins | — |
| 10 | `capacity` | Free place upgrade | — |
| 0 | `auto` | Free time upgrade | — |
| 15 | `blueMultiply` | Blue 2→3 | 7 |
| 20 | `coins10` | 10 coins | — |
| 25 | `blueToRed` | Blue 2→red | 5 |
| 30 | `redToBlue` | Red→blue | 5 |
| 35 | `blueToGreen` | Blue→green | 10 |
| 40 | `splitAny` | Any 2→3 | 20 |
| 50 | `life` | Extra life | — |
| 60 | `redToGreen` | Red→green | 5 |
| 90 | `redBlueToYellow` | Red+blue→yellow | 10 |
| 120 | `redTwoBlueToYellow` | Red+2 blue→2 yellow | 20 |
| 150 | `coins20` | 20 coins | — |
| 250 | `redToBlueGreen` | Red→blue+green | 5 |
| 300 | `coins50` | 50 coins | — |
| 500 | `bomb` | Bomb | 25 |

When changing progression, update this overview and the boundary tests in [game.test.ts](../tests/game.test.ts) and [powerups.test.ts](../tests/powerups.test.ts).

### Bombs and catastrophes

Collecting a bomb adds one item to stock; placing it costs 25 coins and starts a three-second simulation-time fuse.
Bombs can be placed anywhere on the map, including on nodes, with at least 24 units between bomb centers.
Their radius is the initial starting source-to-place distance (200 world units); node centers on the boundary are included.
The starting source and its starting place are always protected, including their tokens and original connecting arc.
Other places, transitions, sources and sinks are immediately destroyed, including ghosts and otherwise indestructible nodes.
Their incident arcs, arcs crossing the blast circle and affected token flights are lost; surviving transitions regain their loose connectors.
Cancelled sink firings release their demand reservations so the sink can be rewired and supplied again.
Bomb destruction gives no refunds, rewards, deliveries or starvation life penalties; destroyed sinks are recorded in the statistics death timeline.
Player bombs can be removed without refund or destroyed by another blast, without chain reactions.

Every completed epoch divisible by 100 from 1100 schedules one free, randomly positioned catastrophe bomb with a 120-second simulation-time fuse.
Placement must hit at least one live, non-starting place and avoid all live infinite sinks.
If no safe position can be found, the scheduled bomb is retained and placement retries after one simulation second.
Catastrophe bombs cannot be deleted or destroyed by player actions or other explosions.
Infinite sinks also survive catastrophe explosions if they appeared inside the range after placement; player bombs can destroy them.
Armed bombs and deferred catastrophes survive saving/loading and transpose with the map on orientation changes.
Pause freezes both countdowns and explosions.

Placement and armed bombs show the blast radius; a small bomb icon, shrinking countdown circle and remaining seconds identify each armed bomb.
Explosions produce three staggered, vibrating shockwave rings over 1.2 simulation seconds.

## Presentation

Touch-tablet HUD controls and reward cards share a screen-space scale of `clamp(shorter viewport side / 600, 1, 1.5)` for coarse primary pointers.
Phone and mouse-pointer layouts retain their normal size; pixel density controls rendering sharpness, not UI size.
Picking, HUD blocking regions, resource animations and collected-reward destinations use the same scale.
- Transitions with connected arcs all predominantly above or below them use horizontal bars; arcs all predominantly left/right use vertical bars, including in portrait mode.
  Mixed or unconnected transitions retain the screen's default orientation.
  Arc routing, connectors, upgrade marks, hover bounds and picking use that same per-node orientation.
  Source/sink balances use the clear vertical side opposite their connections.
- Endless and survival runs begin with source-to-sink guidance until the first effective click (including selecting a tool or connector), or two completed epochs.
  Ineffective or denied clicks do not dismiss it.
  Default firing/wiring help disappears from epoch 11, and all tool help disappears from epoch 101.
  Pause status remains available, and hidden help releases its HUD space.
  At screen aspect ratios of at least 2:1, visible help sits to the right of the toolbar instead of above it.
  Space for side help stays reserved when it is hidden, so changing tooltip text or visibility never moves or rewraps the toolbar.
  Standard landscape toolbar rows remain centered on the screen, aligned with their centered help text; symmetric side space keeps resource counters clear.
  These ultra-wide layouts use screen width for the zoom-in limit, allowing larger nodes on phones in landscape.
  When a connection circle cannot fit vertically at that zoom, its selected node stays centered on that axis rather than panning to an impossible fit.
- Finite source supply boxes and sink goal boxes share five-per-line grouping, spacing and distance from the node, mirrored upstream/downstream and transposed in portrait.
  Source boxes remain smaller and filled; sink boxes remain larger and outlined.
  Open connectors and balances prefer their normal flow side but flip to the opposite side if it has fewer live attached arcs.
  Ties keep the normal side, and perpendicular arcs do not force a flip.
  Connector arrows retain input/output semantics regardless of their physical side.
  Remaining balance boxes tween to their new positions over 0.25 seconds on side changes and consumption, retaining animation state across net rebuilds.
- The warm off-white background has an extremely subtle soft rose tint.
  A faint, viewport-fixed vignette darkens the edges and becomes slightly stronger while deleting or paused.
- Sink deaths briefly tint the entire screen in the sink's token color, in both survival and endless modes.
  A single low-opacity flash fades over 0.22 seconds, including while the failure popup is open.
  Hearts use a darker red and removal crosses a browner red, distinct from red tokens.
- The survival-over card avoids the fatal sink's current screen position and its camera-scroll destination when space allows.
  It retains a clear position while the camera moves, accounts for its appearance overshoot and gentle bob, and falls back to the center if the screen is too constrained.
- Mini Metro-like palette (`src/render/style.ts`); portrait screens (height > 1.1 × width) transpose node coordinates, so the flow runs top to bottom and transition bars default to horizontal.
- Arcs are octilinear: a diagonal leg at the place and a straight leg (≥ 44 units where possible) along the flow axis into the transition; steep arcs get an extra leg perpendicular to the flow at the place.
  Several arcs on the same side of a transition attach at spread-out points on the bar.
- Arcs are drawn in the color of the tokens they move (ink for "any"), with one chevron per token moved (up to 5, then a "×n" label).
- Tokens from one firing on the same arc travel side by side.
  Tokens hop (lift, grow, shadow) between their slot inside a place and the arc.
  Finite-source emissions start at their supply box, and matching sink inputs hop onto the specific demand box they satisfy without changing simulation timing.
- Sink outlines use their goal colors; multi-color sinks show each color around their outline.
- Place size shows its capacity: one, seven or nineteen tokens, stacked from the bottom in outlined boxes.
- Sources with a `supply` show one box per remaining firing upstream of them; exhausted sources show a check mark and fade away.
- Spawned sources and sinks fade and scale in, and shrink and fade out when resolved or timed out. Reward choices similarly animate in and out without delaying collection or expiry.
- Active expiry countdowns show a shrinking ring: black for sources, which cost no lives, and red for sinks.
  Timed-out sources and sinks show a cross before disappearing.
- Open ports use thinner dashed stubs and small dashed 5-unit-radius plugs, against the flow for inputs and along it for outputs.
  Dashed highlights pulse softly, the selected one more strongly, with a line to the pointer; hit tolerance is unchanged.
- Deletion mode gives the background a subtle tint matching the brown-red removal cross, with a stronger outline around a held deletion target.
- Ghosts are drawn at 30% opacity.
- Build brushes keep the union of build ranges warm off-white against a slightly darker grey outside, with blocked clearance areas around all nodes greyed out for the selected node kind.
  When building from a selected place or transition port, the highlighted area is also clipped to that endpoint's connection range.
  The overlay fades in and out over 250 ms and previews the node under the pointer, red if it cannot go there.
  When wiring from a place, plugs whose transitions cannot connect are dimmed instead of pulsing or highlighting on hover.
  Transition bodies show one small bar per successful player-applied time upgrade, including free upgrades but not pre-existing automation.
- A ring shows the connection range around the selected plug's transition or selected place, and around a node preview while building.
  Reachable places, or transitions with loose ends and their plugs, pulse within the ring.
- Enabled player transitions are dark and pulse; disabled ones are grey and shake when tapped.
  Firing inputs triggers a shrinking outline, and outputs trigger an expanding outline when they begin traveling.
  Sources show only the emission outline and sinks only the attraction outline; overlapping firings can show both.
  Timed transitions (sources) fill up with their color (from the bottom; from the left in portrait).
- Goal sinks show one empty box per token still wanted, to their right (below in portrait).
- The win popup dims the screen, pops in with a back-out ease and confetti, and blocks input.
  Its animation runs on real time because the simulation clock is stopped.
- The HUD shows the delivery count, game time and epoch at the top left, and the coin balance at the bottom left, with small screen-space coin flights between the balance and the affected node.
  Time and epoch have separate backplates, with space reserved for a three-digit minute count so the epoch does not move as time changes.
  Pause and restart controls are at the top right; an in-game restart confirmation pauses play and restores its previous pause state when cancelled.
- UI text uses uppercase Fredoka, bundled under the SIL Open Font License.
- Reward choices use compact toolbar icons without text on pulsing grey backgrounds and remain screen-sized when zooming, with a shrinking expiry bar; numbers show coin amounts and kit prices.
  A collected choice is highlighted and flies toward its toolbar button or the coin balance; the unchosen item fades away.
  Camera bounds include uncollected rewards.
  The toolbar places unlocked upgrades after firing and before transition kits, with removal last and a little extra space before it.
  Selecting a tool gives its icon a subtle 0.2-second hop, then it rests on the same baseline as other tools; the button and hit area stay stationary.
  A white background and thicker border persist to indicate selection.
  It wraps into rows as needed and shows stock in green (free) or black (limited paid) badges, and prices in orange badges.
