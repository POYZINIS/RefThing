#pragma once

#include <juce_audio_processors/juce_audio_processors.h>

#include <cstdint>
#include <functional>
#include <vector>

namespace refthing
{

/** Where an editor goes inside RefThing's window. Physical pixels, measured
    from the top-left corner of the app's page (its web view). */
struct Placement
{
    int x = 0, y = 0;                         // the editor's top-left corner
    juce::Rectangle<int> visible;             // the part of the page it may cover
    std::vector<juce::Rectangle<int>> holes;  // parts of that the app keeps for itself
    int boardButtons = 0;                     // mouse buttons that stay the app's on the editor:
                                              // bit 0 the left, 1 the middle, 2 the right

    bool operator== (const Placement& other) const
    {
        return x == other.x && y == other.y && visible == other.visible && holes == other.holes
            && boardButtons == other.boardButtons;
    }
};

/** Marks a window as one of the host's own for showing an editor (an
    `EditorView`, or a plugin's window of its own): such a window is never
    taken for something a plugin opened from its editor (a menu, a list). */
void markEditorWindow (void* nativeWindow);

/**
    A plugin's own editor with no window frame around it, for showing inside
    RefThing: the plugin draws itself, exactly as it would in any host.

    The view is always "shown" as far as the plugin can tell, so it keeps
    drawing. It is in one of three states:

    - parked: where no one sees it or can click it. RefThing takes pictures
      of it there (capture) and paints them into the plugin's node;
    - ready: still out of sight, but it knows where its node is in the app's
      window (place). The moment the pointer is over that place it is
    - shown: over the node, owned by the app's window — the real thing, taking
      the mouse and keyboard as in any host. It goes back to ready when the
      pointer has left it (and nothing of the plugin's is still in use: no
      button held on it, no menu of its own open).

    What the pointer does on a shown view is the plugin's, with two things
    kept for the app (the board's camera, which would otherwise be out of
    reach wherever a plugin covers the window): a press of a mouse button
    the app named as its own (`Placement::boardButtons`), and a turn of the
    wheel the plugin does nothing with. For either the view steps aside (it
    goes back to ready) and the press or the turn is handed on to the app's
    page, which has the rest of the gesture from the system by itself.

    A plugin with no editor of its own gets JUCE's generic one (a control per
    parameter).
*/
class EditorView final : public juce::Component,
                         private juce::ComponentListener,
                         private juce::Timer
{
public:
    explicit EditorView (juce::AudioProcessor&);
    ~EditorView() override;

    /** JUCE's generic editor is standing in for one the plugin doesn't have. */
    bool generic = false;

    /** Told what became of the view: "shown", "hidden" (the pointer came
        onto it, left it), or "pressed" with the mouse button (0 left,
        1 middle, 2 right) that went down on it. */
    std::function<void (const juce::String& what, int button)> onEvent;

    /** The editor's own size in logical pixels: what its node takes on the
        board at 100% zoom. Not changed by `fit`. */
    juce::Point<int> naturalSize() const        { return natural; }

    /** Physical pixels to a logical one, on the screen the view is on. */
    double scale() const;

    /** How much larger than its own size the plugin is drawing its editor
        now (1: as it is). */
    double zoom() const noexcept                { return zoomed; }

    /** The plugin was asked to draw its editor at another size and didn't:
        it is used only at its own. */
    bool isFixed() const noexcept               { return fixedSize; }

    /** How often the plugin has said that something of it changed (a
        parameter, a gesture begun on one). Set by whoever listens to the
        plugin; may be read on any thread's count. */
    std::function<juce::uint32()> changeCount;

    /** For the host's own message hook: a mouse message (a `MSG`) on its way
        to a window of this thread. True when it is not the plugin's to have
        — the view has handed it to the app instead. */
    bool intercept (void* message);

    enum class Fit { yes, pending, no };

    /** Have the plugin draw its editor `width` by `height` physical pixels —
        the size its node has on screen — by telling it the scale to draw at
        (as a host does for a denser screen). `yes`: it is that size now;
        `pending`: asked, and the plugin hasn't answered yet (ask again);
        `no`: it can't be (the plugin keeps its own size, or not that far). */
    Fit fit (int width, int height);

    /** Out of sight, still drawing. */
    void park();

    /** While parked: onto the screen the main window of process `appProcess`
        is on, so the editor is drawn at that screen's scale — the size it
        will have when it is placed there. */
    void stayWith (std::uint32_t appProcess);

    /** Ready over the page of the main window of process `appProcess`: shown
        there whenever the pointer is over it. False (and parked) when that
        isn't possible: no such window, the window is minimised, or nothing
        of the editor would show.

        A view first made ready shows only once the pointer has moved: an
        editor never comes up under a pointer that is standing still (the
        board was scrolled or zoomed under it).

        A placement is kept only while it is asked for: the page repeats it
        (about once a second), and a view not placed again within `leaseMs`
        parks itself. So an editor never stays over the app after the page
        that put it there has gone (reloaded, crashed, closed). */
    bool place (std::uint32_t appProcess, const Placement&);

    static constexpr juce::uint32 leaseMs = 3000;

    bool isPlaced() const noexcept    { return stage != Stage::parked; }
    bool isShown() const noexcept     { return stage == Stage::shown && ! leaving; }

    /** A picture of the editor as it is drawing itself now, in physical
        pixels — shrunk to `maxWidth` across when that is less (0: as it
        is). Null when the system wouldn't give one. */
    juce::Image capture (int maxWidth);

    /** Milliseconds since the view was made: a plugin needs a moment before
        its first picture is worth taking. */
    juce::uint32 age() const;

    /** When a picture was last asked for, or the view placed (the engine
        closes a view nobody is looking at). */
    juce::uint32 lastUsed = 0;

    void resized() override;
    void paint (juce::Graphics&) override;

private:
    enum class Stage { parked, ready, shown };

    void componentMovedOrResized (juce::Component&, bool wasMoved, bool wasResized) override;
    void timerCallback() override;
    juce::RectangleList<int> shownParts() const;
    bool applyPlacement();
    void conceal (bool toTheBack);
    void giveBackKeyboard();
    void show();
    void hide();
    void standBack();
    void setZoom (double);
    void tell (const juce::String& what, int button = -1);
    juce::Point<int> editorSize() const;
    void watchInput (bool);
    bool boardPress (void* message, int button, unsigned down);
    bool wheelTurned (void* message);
    void settleWheel();
    void handToApp (unsigned what, std::uintptr_t keys, juce::Point<int> onScreen);
    juce::Point<int> spotAt (juce::Point<int> onScreen) const;
    bool isControl (juce::Point<int> spot) const;
    void rememberControl (juce::Point<int> spot);
    std::vector<juce::uint8> look (juce::Rectangle<int> area);
    juce::uint32 changes() const;

    std::unique_ptr<juce::AudioProcessorEditor> editor;
    juce::uint32 madeAt = 0;

    // The editor's size.
    juce::Point<int> natural;       // its own, logical px
    double zoomed = 1.0;            // the scale it was last asked to draw at
    bool fixedSize = false;         // asked for another size, it kept its own
    juce::Point<int> askedFor;      // the size last asked of it, physical px
    juce::uint32 zoomAskedAt = 0;   // when (0: it has answered)
    bool zooming = false;           // inside that request

    // Its place in the app.
    Stage stage = Stage::parked;
    bool clipped = false;           // shown with part of it cut away
    Placement placement;
    void* owner = nullptr;          // the app window the view is placed over (HWND)
    void* page = nullptr;           // the part of it the page is drawn in (HWND)
    juce::Point<int> lastOrigin;    // where the page was on screen when last shown
    juce::uint32 placedAt = 0;      // when it was last asked to be there

    // The pointer.
    juce::Point<int> pointerAtPlace;    // where it was when the view was made ready
    bool waitingForMove = false;        // not shown until it has moved from there
    int buttons = 0;                    // the mouse buttons down at the last look
    juce::uint32 releasedAt = 0;        // when the last of them came up
    bool held = false;                  // a button went down on the editor and is still down
    bool reached = false;               // the pointer was found on the editor since it was shown
    juce::uint32 stoodBackAt = 0;       // when it last couldn't be shown, or was shown and never reached
    juce::uint32 awaySince = 0;         // since when the pointer is off the editor (0: it is on)
    bool leaving = false;               // off it: waiting for its picture to be taken
    juce::uint32 leftAt = 0;            // ...since when
    juce::uint32 picturedAt = 0;        // when a picture was last taken
    std::vector<void*> othersOpen;      // the host's other windows, as they were when shown

    // Whose the pointer's doing is: the plugin's, or the board's.
    enum class Wheel { untried, plugins };
    struct Notch { std::uintptr_t keys; juce::Point<int> at; };

    Wheel wheel = Wheel::untried;       // this run of the wheel
    juce::uint32 wheelAt = 0;           // when it last turned
    juce::uint32 asideAt = 0;           // when the view stepped aside for a run that was the board's (0: it hasn't)
    juce::uint32 triedAt = 0;           // when the plugin was given the run, to see what it does (0: not being tried)
    juce::uint32 triedChanges = 0;      // what the plugin had said by then
    juce::Rectangle<int> triedArea;     // the part of the editor that is watched, window px
    std::vector<juce::uint8> triedLook; // ...as it looked then
    std::vector<Notch> triedNotches;    // the turns the plugin has had meanwhile
    juce::Point<int> gestureSpot;       // where on the editor the wheel run, or a press, began
    juce::uint32 gestureChanges = 0;    // what the plugin had said when a press began
    std::vector<juce::Point<int>> controls; // where the plugin has shown it has a control

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (EditorView)
};

} // namespace refthing
