#include "EditorView.h"

#include <algorithm>
#include <cmath>
#include <cstdio>

#if JUCE_WINDOWS
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #include <windows.h>
 #include <dwmapi.h>
 #pragma comment (lib, "dwmapi.lib")

 #ifndef PW_RENDERFULLCONTENT
  #define PW_RENDERFULLCONTENT 0x00000002
 #endif
#endif

namespace refthing
{

namespace
{

/** An editor may be asked to draw itself between these many times its own
    size: smaller it can't be used, larger costs the plugin too much. */
constexpr double minZoom = 0.5, maxZoom = 3.0;

/** ...and never more than this many physical pixels along a side. */
constexpr int maxSide = 6000;

/** An editor is "the size asked for" within this many pixels (a plugin
    rounds its own way) — or, a large one, within this part of the size: a
    plugin that keeps its shape, or sizes in steps of its own, lands a few
    pixels off, and is no less usable for it. */
constexpr int sizeSlack = 2;
constexpr double sizeSlackPart = 0.005;

int slackFor (int size)
{
    return juce::jmax (sizeSlack, juce::roundToInt (size * sizeSlackPart));
}

/** A plugin asked for another size has this long to take it. */
constexpr juce::uint32 answerMs = 400;

/** The pointer must have gone this far before a view just made ready shows. */
constexpr int moveSlack = 2;

/** After the last mouse button comes up, nothing is shown for this long:
    whatever the click did to the page (a menu opened, a node dropped) is
    told to the host first. */
constexpr juce::uint32 afterClickMs = 90;

/** Off the editor for this long, the pointer has left it (not crossed a
    seam in it). */
constexpr juce::uint32 awayMs = 40;

/** A view the pointer has left stays up until the app has a picture of it
    as it is now — this long after one was taken, for the app to paint it —
    and no longer than `lingerMs`. */
constexpr juce::uint32 paintMs = 70;
constexpr juce::uint32 lingerMs = 300;

/** A view that couldn't be put in front of the app, or that the pointer was
    never found on once it was, is not tried again for this long (and not
    before the pointer has moved): never on and off in a loop. */
constexpr juce::uint32 retryMs = 500;

/** Turns of the wheel no further apart than this are one run, and whose the
    run is — the plugin's or the board's — is settled once for all of it. */
constexpr juce::uint32 wheelRunMs = 350;

/** A plugin given the wheel has this long to do something with it (change a
    parameter, or how it looks round the pointer) before the turn is taken to
    have been the board's. */
constexpr juce::uint32 wheelTrialMs = 80;

/** How far round the pointer the editor is looked at for that, logical
    pixels each way: about a control's size — what goes on further off (a
    meter, a light that blinks) is not the plugin answering the wheel. */
constexpr int lookReach = 36;

/** A control reaches this far round where the plugin showed it has one, in
    the editor's own pixels; no more than this many are remembered. */
constexpr int controlReach = 14;
constexpr size_t controlsKept = 128;

} // namespace

#if JUCE_WINDOWS

namespace
{

const wchar_t* const editorMark = L"RefThing.Editor";

/** Hidden by the compositor: the window still paints and can be pictured,
    but is neither seen nor clickable. */
void setCloaked (HWND window, bool cloaked)
{
    BOOL value = cloaked ? TRUE : FALSE;
    DwmSetWindowAttribute (window, DWMWA_CLOAK, &value, sizeof (value));
}

bool isCloaked (HWND window)
{
    DWORD cloaked = 0;
    return SUCCEEDED (DwmGetWindowAttribute (window, DWMWA_CLOAKED, &cloaked, sizeof (cloaked))) && cloaked != 0;
}

bool isTopmost (HWND window)
{
    return (GetWindowLongPtr (window, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
}

/** For moving one of the host's windows in the stack of windows, and
    nothing else: not its place or size, not which window is active — and
    never the window it belongs to (which the system would otherwise move
    along with it, to the back of everything if that is where this one is). */
constexpr UINT stackOnly = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER;

/** The nearest window in front of `window` in the stack that is up, not
    counting `except`. */
HWND windowAbove (HWND window, HWND except)
{
    auto* above = GetWindow (window, GW_HWNDPREV);

    while (above != nullptr && (above == except || ! IsWindowVisible (above)))
        above = GetWindow (above, GW_HWNDPREV);

    return above;
}

/** Put `window` directly in front of `appWindow` in the stack — not in
    front of whatever else is in front of the app — and pinned on top exactly
    when the app is.

    The host is not the program in use, and such a program may not bring a
    window of its own to the front. It may put one right behind a given
    window, though: behind the one that is in front of the app's. (Behind a
    window that is pinned on top it becomes pinned as well; unpinned again,
    it is the front one of the rest — which is where the app's window is,
    when what is in front of it is pinned.) */
void stackAbove (HWND window, HWND appWindow)
{
    const auto pinned = isTopmost (appWindow);

    if (windowAbove (appWindow, nullptr) == window && isTopmost (window) == pinned)
        return;

    if (auto* above = windowAbove (appWindow, window))
        SetWindowPos (window, above, 0, 0, 0, 0, stackOnly);
    else
        SetWindowPos (window, HWND_TOPMOST, 0, 0, 0, 0, stackOnly);

    if (isTopmost (window) != pinned)
        SetWindowPos (window, pinned ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, stackOnly);
}

/** The main window of a process: its largest visible, unowned top-level
    window that isn't a tool window. */
HWND findMainWindow (DWORD process)
{
    struct Search
    {
        DWORD process;
        HWND best = nullptr;
        long long area = 0;
    } search { process };

    EnumWindows ([] (HWND window, LPARAM context) -> BOOL
    {
        auto& found = *reinterpret_cast<Search*> (context);
        DWORD windowProcess = 0;
        GetWindowThreadProcessId (window, &windowProcess);

        if (windowProcess != found.process || ! IsWindowVisible (window) || GetWindow (window, GW_OWNER) != nullptr)
            return TRUE;

        if ((GetWindowLongPtr (window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0)
            return TRUE;

        RECT bounds {};
        GetWindowRect (window, &bounds);
        const auto area = (long long) (bounds.right - bounds.left) * (bounds.bottom - bounds.top);

        if (area > found.area)
        {
            found.best = window;
            found.area = area;
        }

        return TRUE;
    }, reinterpret_cast<LPARAM> (&search));

    return search.best;
}

/** Where the page is drawn in an app window: the web view's own window when
    there is one (Tauri's is of class WRY_WEBVIEW), or the window itself. */
HWND findPage (HWND appWindow)
{
    struct Search
    {
        HWND best = nullptr;
        long long area = 0;
    } search;

    EnumChildWindows (appWindow, [] (HWND window, LPARAM context) -> BOOL
    {
        auto& found = *reinterpret_cast<Search*> (context);
        wchar_t name[64] {};
        GetClassNameW (window, name, 64);

        if (wcsncmp (name, L"WRY_WEBVIEW", 11) != 0 || ! IsWindowVisible (window))
            return TRUE;

        RECT bounds {};
        GetClientRect (window, &bounds);
        const auto area = (long long) bounds.right * bounds.bottom;

        if (area > found.area)
        {
            found.best = window;
            found.area = area;
        }

        return TRUE;
    }, reinterpret_cast<LPARAM> (&search));

    return search.best != nullptr ? search.best : appWindow;
}

/** The mouse buttons that are down, as the page numbers them: bit 0 the
    main one, 1 the middle, 2 the other, 3 and 4 the side ones. */
int buttonsDown()
{
    const auto swapped = GetSystemMetrics (SM_SWAPBUTTON) != 0;
    const int keys[] = { swapped ? VK_RBUTTON : VK_LBUTTON, VK_MBUTTON,
                         swapped ? VK_LBUTTON : VK_RBUTTON, VK_XBUTTON1, VK_XBUTTON2 };
    int down = 0;

    for (int index = 0; index < 5; ++index)
        if ((GetAsyncKeyState (keys[index]) & 0x8000) != 0)
            down |= 1 << index;

    return down;
}

/** Where the pointer is (screen pixels) and which buttons are down. */
struct Pointer
{
    POINT at {};
    int buttons = 0;
    bool known = false;
};

/** The real pointer — or, for trying the host without taking the pointer
    away from whoever is at the computer, a stand-in: when the environment
    names a file in REFTHING_VST_POINTER, "x y buttons" is read from it. */
Pointer readPointer()
{
    static const auto standIn = juce::SystemStats::getEnvironmentVariable ("REFTHING_VST_POINTER", {});
    Pointer pointer;

    if (standIn.isNotEmpty())
    {
        const auto parts = juce::StringArray::fromTokens (juce::File (standIn).loadFileAsString(), " \r\n\t", "");

        if (parts.size() >= 2)
        {
            pointer.at = { parts[0].getIntValue(), parts[1].getIntValue() };
            pointer.buttons = parts[2].getIntValue();
            pointer.known = true;
        }

        return pointer;
    }

    pointer.known = GetCursorPos (&pointer.at) != 0;
    pointer.buttons = buttonsDown();
    return pointer;
}

/** Does a plugin draw its editor in a window of another program's — a web
    view's (WebView2, CEF)? Told to draw at another scale, such a plugin
    takes the new size and goes on drawing at its own, in a corner of it. */
bool drawsInAnotherProgram (HWND window)
{
    struct Search
    {
        DWORD host;
        bool found = false;
    } search { GetCurrentProcessId() };

    EnumChildWindows (window, [] (HWND child, LPARAM context) -> BOOL
    {
        auto& looking = *reinterpret_cast<Search*> (context);
        DWORD process = 0;
        GetWindowThreadProcessId (child, &process);
        looking.found = process != 0 && process != looking.host;
        return looking.found ? FALSE : TRUE;
    }, reinterpret_cast<LPARAM> (&search));

    return search.found;
}

/** The windows on this thread — where plugins draw — that are up and not
    the host's own editor windows: what plugins have opened themselves. */
std::vector<void*> pluginWindows()
{
    std::vector<void*> found;

    EnumThreadWindows (GetCurrentThreadId(), [] (HWND window, LPARAM context) -> BOOL
    {
        if (! IsWindowVisible (window) || GetPropW (window, editorMark) != nullptr || isCloaked (window))
            return TRUE;

        RECT bounds {};
        GetWindowRect (window, &bounds);

        if (bounds.right - bounds.left > 4 && bounds.bottom - bounds.top > 4)
            reinterpret_cast<std::vector<void*>*> (context)->push_back (window);

        return TRUE;
    }, reinterpret_cast<LPARAM> (&found));

    return found;
}

/** Is the window under the pointer the editor `view`, or something its
    plugin opened from it (a menu, a list: a window of this process, or one
    that belongs to the view)? */
bool belongsTo (HWND view, HWND under)
{
    if (under == nullptr)
        return false;

    auto* root = GetAncestor (under, GA_ROOT);

    for (auto* window = root; window != nullptr; window = GetWindow (window, GW_OWNER))
        if (window == view)
            return true;

    // Another of the host's editors is not this one's.
    if (GetPropW (root, editorMark) != nullptr)
        return false;

    DWORD process = 0;
    GetWindowThreadProcessId (root, &process);
    return process == GetCurrentProcessId();
}

/** Do two looks at the same part of an editor show the same thing? (All but
    a speck of it: a caret that blinks is not the plugin answering.) */
bool sameLook (const std::vector<juce::uint8>& before, const std::vector<juce::uint8>& after)
{
    if (before.empty() || before.size() != after.size())
        return false;

    size_t changed = 0;

    for (size_t at = 0; at + 3 < before.size(); at += 4)
        if (std::abs ((int) before[at] - (int) after[at]) > 10
            || std::abs ((int) before[at + 1] - (int) after[at + 1]) > 10
            || std::abs ((int) before[at + 2] - (int) after[at + 2]) > 10)
            ++changed;

    return changed * 2000 <= before.size() / 4;
}

/** The views that are up right now, and the hook through which each has its
    say on the mouse messages of this thread — the thread plugins' windows
    live on — before the plugin gets them (`EditorView::intercept`). */
std::vector<EditorView*> viewsUp;
HHOOK inputHook = nullptr;

LRESULT CALLBACK filterInput (int code, WPARAM wParam, LPARAM lParam)
{
    if (code == HC_ACTION && wParam == PM_REMOVE && ! viewsUp.empty())
    {
        auto* message = reinterpret_cast<MSG*> (lParam);

        if (message != nullptr && message->message >= WM_MOUSEFIRST && message->message <= WM_MOUSELAST)
        {
            // (A copy: a view that takes a message comes down, and leaves the list.)
            const auto views = viewsUp;

            for (auto* view : views)
            {
                if (view->intercept (message))
                {
                    // Not for the plugin after all.
                    message->message = WM_NULL;
                    break;
                }
            }
        }
    }

    return CallNextHookEx (nullptr, code, wParam, lParam);
}

} // namespace

void markEditorWindow (void* nativeWindow)
{
    if (auto* window = static_cast<HWND> (nativeWindow))
        SetPropW (window, editorMark, reinterpret_cast<HANDLE> (static_cast<INT_PTR> (1)));
}

#else

void markEditorWindow (void*) {}

#endif

//==============================================================================
EditorView::EditorView (juce::AudioProcessor& processor)
{
    editor.reset (processor.hasEditor() ? processor.createEditorIfNeeded() : nullptr);

    if (editor == nullptr)
    {
        editor = std::make_unique<juce::GenericAudioProcessorEditor> (processor);
        generic = true;
    }

    setOpaque (true);
    addAndMakeVisible (*editor);
    natural = editorSize();
    setSize (natural.x, natural.y);
    editor->addComponentListener (this);

    // No frame, no taskbar button, and hidden by the compositor before it is
    // first shown: it never flashes up on the desktop.
    addToDesktop (0);

   #if JUCE_WINDOWS
    if (auto* window = static_cast<HWND> (getWindowHandle()))
    {
        setCloaked (window, true);
        markEditorWindow (window);
    }
   #endif

    setVisible (true);
    madeAt = lastUsed = juce::Time::getMillisecondCounter();
}

EditorView::~EditorView()
{
    stopTimer();
    onEvent = nullptr;
    watchInput (false);

    if (editor != nullptr)
        editor->removeComponentListener (this);

   #if JUCE_WINDOWS
    // Let go of the app's window before ours goes.
    if (auto* window = static_cast<HWND> (getWindowHandle()))
    {
        setCloaked (window, true);
        SetWindowLongPtr (window, GWLP_HWNDPARENT, 0);
        RemovePropW (window, editorMark);
    }
   #endif

    removeFromDesktop();

    // The editor goes before the plugin it belongs to.
    editor.reset();
}

juce::Point<int> EditorView::editorSize() const
{
    // In the view's own space: an editor drawn at another scale by a
    // transform (JUCE's generic one) is that much larger in it.
    const auto bounds = editor != nullptr ? editor->getBoundsInParent() : juce::Rectangle<int>();
    return { juce::jmax (1, bounds.getWidth()), juce::jmax (1, bounds.getHeight()) };
}

double EditorView::scale() const
{
    if (const auto* peer = getPeer())
        return peer->getPlatformScaleFactor();

    return 1.0;
}

juce::uint32 EditorView::age() const
{
    return juce::Time::getMillisecondCounter() - madeAt;
}

void EditorView::tell (const juce::String& what, int button)
{
    if (onEvent != nullptr)
        onEvent (what, button);
}

void EditorView::resized()
{
    if (editor != nullptr)
        editor->setTopLeftPosition (0, 0);
}

void EditorView::paint (juce::Graphics& g)
{
    g.fillAll (generic ? getLookAndFeel().findColour (juce::ResizableWindow::backgroundColourId)
                       : juce::Colours::black);
}

void EditorView::componentMovedOrResized (juce::Component&, bool, bool wasResized)
{
    if (! wasResized || editor == nullptr)
        return;

    // The view is always exactly its editor.
    const auto size = editorSize();
    setSize (size.x, size.y);

    // An answer to `fit` long past: no longer waited for.
    if (zoomAskedAt != 0 && juce::Time::getMillisecondCounter() - zoomAskedAt > answerMs * 5)
        zoomAskedAt = 0;

    // The plugin's own doing (not its answer to `fit`): its own size changed.
    if (! zooming && zoomAskedAt == 0)
    {
        const juce::Point<int> own (juce::jmax (1, juce::roundToInt (size.x / zoomed)),
                                    juce::jmax (1, juce::roundToInt (size.y / zoomed)));

        // (Drawn at another scale it is only about that many times its own
        // size: what it is off by is its rounding, not a new size.)
        if (juce::approximatelyEqual (zoomed, 1.0)
            || std::abs (own.x - natural.x) > slackFor (natural.x) || std::abs (own.y - natural.y) > slackFor (natural.y))
        {
            if (own != natural)
                controls.clear();   // laid out anew: its controls are elsewhere

            natural = own;
        }
    }

    if (stage == Stage::shown && ! applyPlacement())
        park();
}

//==============================================================================
#if JUCE_WINDOWS

EditorView::Fit EditorView::fit (int width, int height)
{
    auto* window = static_cast<HWND> (getWindowHandle());

    if (window == nullptr || editor == nullptr || width <= 0 || height <= 0)
        return Fit::no;

    const auto isThatSize = [&]
    {
        RECT bounds {};
        GetClientRect (window, &bounds);
        return std::abs ((int) bounds.right - width) <= slackFor (width)
            && std::abs ((int) bounds.bottom - height) <= slackFor (height);
    };

    // A web view's plugin is never asked for another scale — and one that
    // was, before its web view was there, is put back to its own.
    if (! fixedSize && drawsInAnotherProgram (window))
    {
        std::fputs ("editor: drawn in a web view; used at its own size only\n", stderr);
        std::fflush (stderr);

        fixedSize = true;
        zoomAskedAt = 0;

        if (! juce::approximatelyEqual (zoomed, 1.0))
            setZoom (1.0);
    }

    if (isThatSize())
    {
        zoomAskedAt = 0;
        return Fit::yes;
    }

    if (fixedSize)
        return Fit::no;

    const auto wanted = width / (natural.x * scale());

    if (wanted < minZoom || wanted > maxZoom || width > maxSide || height > maxSide)
        return Fit::no;

    const auto now = juce::Time::getMillisecondCounter();
    const juce::Point<int> target (width, height);

    if (zoomAskedAt != 0 && askedFor == target)
    {
        if (now - zoomAskedAt < answerMs)
            return Fit::pending;

        // Asked, waited, and it is some other size. (What becomes of it is
        // said once, for whoever reads the app's log to see why a plugin is
        // live at 100% only.)
        RECT bounds {};
        GetClientRect (window, &bounds);

        std::fprintf (stderr, "editor: asked to be %dx%d, it is %ldx%ld; used at its own size only\n",
                      width, height, bounds.right, bounds.bottom);
        std::fflush (stderr);

        fixedSize = true;
        zoomAskedAt = 0;
        setZoom (1.0);
        return Fit::no;
    }

    askedFor = target;
    zoomAskedAt = juce::jmax ((juce::uint32) 1, now);
    setZoom (wanted);

    if (! isThatSize())
        return Fit::pending;

    zoomAskedAt = 0;
    return Fit::yes;
}

void EditorView::setZoom (double value)
{
    {
        const juce::ScopedValueSetter<bool> inside (zooming, true);
        zoomed = value;

        // As a host tells a plugin of a denser screen: the plugin draws its
        // editor that much larger (or smaller), itself.
        editor->setScaleFactor ((float) value);
    }

    const auto size = editorSize();
    setSize (size.x, size.y);
}

void EditorView::conceal (bool toTheBack)
{
    clipped = false;

    // Whatever the wheel was doing there is over.
    wheel = Wheel::untried;
    triedAt = 0;
    triedNotches.clear();
    triedLook.clear();

    auto* window = static_cast<HWND> (getWindowHandle());

    if (window == nullptr)
        return;

    setCloaked (window, true);

    // No longer the app's: a window the app owned, and that was last used,
    // would be given the keyboard whenever the app is switched to.
    SetWindowLongPtr (window, GWLP_HWNDPARENT, 0);
    SetWindowRgn (window, nullptr, FALSE);

    if (isTopmost (window))
        SetWindowPos (window, HWND_NOTOPMOST, 0, 0, 0, 0, stackOnly);

    // Out of the pointer's reach where it is — in front of the app, ready to
    // be seen again. Parked, it goes behind everything.
    if (toTheBack)
        SetWindowPos (window, HWND_BOTTOM, 0, 0, 0, 0, stackOnly);
}

void EditorView::giveBackKeyboard()
{
    // The plugin was clicked, so its window has the keyboard: once it is out
    // of sight the app has it again, not a window nobody can see.
    auto* window = static_cast<HWND> (getWindowHandle());
    auto* appWindow = static_cast<HWND> (owner);

    if (window != nullptr && GetForegroundWindow() == window && IsWindow (appWindow))
        SetForegroundWindow (appWindow);
}

void EditorView::park()
{
    stopTimer();
    const auto wasSeen = isShown();

    if (stage == Stage::shown)
        giveBackKeyboard();

    stage = Stage::parked;
    leaving = false;
    held = false;
    awaySince = 0;
    asideAt = 0;
    watchInput (false);
    conceal (true);
    owner = nullptr;
    page = nullptr;

    if (wasSeen)
        tell ("hidden");
}

void EditorView::stayWith (std::uint32_t appProcess)
{
    auto* window = static_cast<HWND> (getWindowHandle());
    auto* appWindow = stage == Stage::shown ? nullptr : findMainWindow ((DWORD) appProcess);

    if (window == nullptr || appWindow == nullptr || IsIconic (appWindow))
        return;

    auto theirs = MonitorFromWindow (appWindow, MONITOR_DEFAULTTONEAREST);

    if (theirs == MonitorFromWindow (window, MONITOR_DEFAULTTONEAREST))
        return;

    MONITORINFO screen {};
    screen.cbSize = sizeof (screen);

    if (GetMonitorInfo (theirs, &screen))
        SetWindowPos (window, nullptr, screen.rcMonitor.left, screen.rcMonitor.top, 0, 0,
                      SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
}

bool EditorView::place (std::uint32_t appProcess, const Placement& where)
{
    lastUsed = placedAt = juce::Time::getMillisecondCounter();

    auto* appWindow = findMainWindow ((DWORD) appProcess);

    if (appWindow == nullptr || IsIconic (appWindow))
    {
        park();
        return false;
    }

    // Asked again for the place it already has (the page does, to keep it):
    // nothing changes. (A view that is shown follows its window by itself.)
    if (stage != Stage::parked && owner == appWindow && placement == where && IsWindow (static_cast<HWND> (page)))
        return true;

    owner = appWindow;
    page = findPage (appWindow);
    placement = where;

    if (shownParts().isEmpty() || (stage == Stage::shown && ! applyPlacement()))
    {
        park();
        return false;
    }

    if (stage == Stage::parked)
    {
        stage = Stage::ready;
        const auto pointer = readPointer();
        pointerAtPlace = { (int) pointer.at.x, (int) pointer.at.y };
        waitingForMove = true;
        buttons = pointer.buttons;
        startTimerHz (60);
    }

    return true;
}

juce::RectangleList<int> EditorView::shownParts() const
{
    auto* window = static_cast<HWND> (getWindowHandle());
    auto* pageWindow = static_cast<HWND> (page);

    if (window == nullptr || ! IsWindow (pageWindow))
        return {};

    RECT pageBounds {}, ours {};
    GetClientRect (pageWindow, &pageBounds);
    GetWindowRect (window, &ours);

    // What may show of the editor, measured from its own corner.
    const auto allowed = placement.visible
                             .getIntersection ({ 0, 0, (int) pageBounds.right, (int) pageBounds.bottom })
                             .translated (-placement.x, -placement.y)
                             .getIntersection ({ 0, 0, (int) (ours.right - ours.left), (int) (ours.bottom - ours.top) });

    juce::RectangleList<int> shown (allowed);

    for (const auto& hole : placement.holes)
        shown.subtract (hole.translated (-placement.x, -placement.y));

    return shown;
}

bool EditorView::applyPlacement()
{
    auto* window = static_cast<HWND> (getWindowHandle());
    auto* appWindow = static_cast<HWND> (owner);
    auto* pageWindow = static_cast<HWND> (page);

    if (window == nullptr || ! IsWindow (appWindow) || ! IsWindow (pageWindow))
        return false;

    const auto shown = shownParts();

    if (shown.isEmpty())
        return false;

    POINT origin { 0, 0 };
    ClientToScreen (pageWindow, &origin);
    RECT ours {};
    GetWindowRect (window, &ours);
    const juce::Rectangle<int> whole (0, 0, (int) (ours.right - ours.left), (int) (ours.bottom - ours.top));

    clipped = ! (shown.getNumRectangles() == 1 && shown.getRectangle (0) == whole);

    if (clipped)
    {
        auto region = CreateRectRgn (0, 0, 0, 0);

        for (const auto& part : shown)
        {
            auto piece = CreateRectRgn (part.getX(), part.getY(), part.getRight(), part.getBottom());
            CombineRgn (region, region, piece, RGN_OR);
            DeleteObject (piece);
        }

        // The system keeps the region from here.
        SetWindowRgn (window, region, TRUE);
    }
    else
    {
        SetWindowRgn (window, nullptr, TRUE);
    }

    stackAbove (window, appWindow);
    SetWindowPos (window, nullptr, origin.x + placement.x, origin.y + placement.y, 0, 0,
                  SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);

    // The app's own window from here (it stays in front of it, and goes
    // when it is minimised) — only now that it is in front of it: one made
    // the app's while behind it takes the app's window to the back with it.
    if (GetWindowLongPtr (window, GWLP_HWNDPARENT) != reinterpret_cast<LONG_PTR> (appWindow))
        SetWindowLongPtr (window, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR> (appWindow));

    lastOrigin = { (int) origin.x, (int) origin.y };
    return true;
}

void EditorView::show()
{
    if (! applyPlacement())
        return park();

    auto* window = static_cast<HWND> (getWindowHandle());

    // Not in front of the app after all (the system wouldn't have it): it
    // would be up where nobody can see or reach it.
    if (windowAbove (static_cast<HWND> (owner), nullptr) != window)
    {
        conceal (false);
        return standBack();
    }

    // What the plugins already have open is not opened from this editor.
    othersOpen = pluginWindows();

    setCloaked (window, false);
    stage = Stage::shown;
    leaving = false;
    held = false;
    reached = false;
    awaySince = 0;
    asideAt = 0;
    watchInput (true);
    tell ("shown");
}

void EditorView::hide()
{
    const auto wasSeen = isShown();
    giveBackKeyboard();
    conceal (false);
    stage = Stage::ready;
    waitingForMove = false;
    leaving = false;
    held = false;
    awaySince = 0;

    // Up, and the pointer was never found on it: not straight up again.
    if (! reached)
        standBack();

    if (wasSeen)
        tell ("hidden");
}

void EditorView::standBack()
{
    const auto pointer = readPointer();
    pointerAtPlace = { (int) pointer.at.x, (int) pointer.at.y };
    waitingForMove = true;
    stoodBackAt = juce::Time::getMillisecondCounter();
}

void EditorView::timerCallback()
{
    if (stage == Stage::parked)
        return stopTimer();

    auto* window = static_cast<HWND> (getWindowHandle());
    auto* appWindow = static_cast<HWND> (owner);
    auto* pageWindow = static_cast<HWND> (page);
    const auto now = juce::jmax ((juce::uint32) 1, juce::Time::getMillisecondCounter());

    // The app's window is gone: nothing to sit in. Or the page has stopped
    // asking for the editor (it was reloaded, or is stuck): let go.
    if (window == nullptr || ! IsWindow (appWindow) || ! IsWindow (pageWindow) || now - placedAt > leaseMs)
        return park();

    // The plugin has had the wheel long enough to show what it does with it.
    if (stage == Stage::shown && triedAt != 0 && now - triedAt >= wheelTrialMs)
        settleWheel();

    const auto read = readPointer();

    if (! read.known)
        return;

    const auto pointer = read.at;
    const auto down = read.buttons;
    const auto pressed = down & ~buttons;

    if (down == 0 && buttons != 0)
        releasedAt = now;

    buttons = down;

    POINT origin { 0, 0 };
    ClientToScreen (pageWindow, &origin);

    if (stage == Stage::ready)
    {
        if (waitingForMove && (std::abs ((int) pointer.x - pointerAtPlace.x) > moveSlack
                               || std::abs ((int) pointer.y - pointerAtPlace.y) > moveSlack))
            waitingForMove = false;

        // Not under a pointer that hasn't moved, not in the middle of a
        // drag, and not before the page has said what a click changed.
        if (waitingForMove || down != 0 || now - releasedAt < afterClickMs || IsIconic (appWindow)
            || now - stoodBackAt < retryMs)
            return;

        const juce::Point<int> onEditor ((int) pointer.x - (int) origin.x - placement.x,
                                         (int) pointer.y - (int) origin.y - placement.y);

        if (! shownParts().containsPoint (onEditor))
            return;

        // ...and the app is what the pointer is really over there.
        if (auto* under = WindowFromPoint (pointer); under != nullptr && GetAncestor (under, GA_ROOT) == appWindow)
            show();

        return;
    }

    // Shown. The app's window was moved: go with it.
    if ((origin.x != lastOrigin.x || origin.y != lastOrigin.y) && ! applyPlacement())
        return park();

    const auto on = belongsTo (window, WindowFromPoint (pointer));
    reached = reached || on;

    if (pressed != 0)
    {
        held = on;

        if (on)
        {
            // Where a press began, and what the plugin had said by then: one
            // that changes something of the plugin's was on a control.
            gestureSpot = spotAt ({ (int) pointer.x, (int) pointer.y });
            gestureChanges = changes();

            for (int button = 0; button < 3; ++button)
                if ((pressed & (1 << button)) != 0)
                    tell ("pressed", button);
        }
        else if (leaving)
        {
            // The app is being used: out of its way at once.
            return hide();
        }
    }

    if (down == 0)
    {
        if (held && changes() != gestureChanges)
            rememberControl (gestureSpot);

        held = false;
    }

    // Still in use: the pointer is on it, a button that went down on it is
    // held (a knob being turned, however far the pointer goes), or a window
    // the plugin opened from it is up (a menu, a list).
    const auto inUse = [&]
    {
        if (on || held)
            return true;

        for (auto* other : pluginWindows())
            if (std::find (othersOpen.begin(), othersOpen.end(), other) == othersOpen.end())
                return true;

        return false;
    };

    if (inUse())
    {
        awaySince = 0;

        if (leaving)
        {
            leaving = false;
            tell ("shown");
        }

        return;
    }

    if (awaySince == 0)
        awaySince = now;

    if (! leaving)
    {
        if (now - awaySince < awayMs)
            return;

        // The pointer has left it. The app is told, and takes a picture of
        // the editor as it is now; the editor stays up until that picture
        // is there to take its place (so nothing jumps back for a moment).
        leaving = true;
        leftAt = now;
        tell ("hidden");

        // (With part of it cut away it can't be pictured where it is.)
        if (clipped)
            hide();

        return;
    }

    const auto pictured = (juce::int32) (picturedAt - leftAt) >= 0 && picturedAt != 0;

    if ((pictured && now - picturedAt >= paintMs) || now - leftAt >= lingerMs)
        hide();
}

//==============================================================================
void EditorView::watchInput (bool on)
{
    const auto listed = std::find (viewsUp.begin(), viewsUp.end(), this);

    if (on && listed == viewsUp.end())
        viewsUp.push_back (this);
    else if (! on && listed != viewsUp.end())
        viewsUp.erase (listed);

    // (Once there, the hook stays: with no view up it lets everything by.)
    if (on && inputHook == nullptr)
        inputHook = SetWindowsHookExW (WH_GETMESSAGE, filterInput, nullptr, GetCurrentThreadId());
}

bool EditorView::intercept (void* raw)
{
    const auto& message = *static_cast<MSG*> (raw);
    auto* window = static_cast<HWND> (getWindowHandle());

    if (window == nullptr)
        return false;

    // Only what is on its way to the editor itself: not to a menu or a list
    // its plugin has opened from it (those are windows of their own).
    if (message.hwnd != window && ! IsChild (window, message.hwnd))
        return false;

    if (stage != Stage::shown)
    {
        // A turn of the wheel that was already on its way here when the view
        // stepped aside for the board: the board's, like the rest of its run.
        const auto now = juce::jmax ((juce::uint32) 1, juce::Time::getMillisecondCounter());

        if (message.message != WM_MOUSEWHEEL || asideAt == 0 || now - asideAt > wheelRunMs)
            return false;

        asideAt = now;
        handToApp (WM_MOUSEWHEEL, (std::uintptr_t) message.wParam,
                   { (int) (short) LOWORD (message.lParam), (int) (short) HIWORD (message.lParam) });
        return true;
    }

    switch (message.message)
    {
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK:  return boardPress (raw, 0, WM_LBUTTONDOWN);
        case WM_MBUTTONDOWN:
        case WM_MBUTTONDBLCLK:  return boardPress (raw, 1, WM_MBUTTONDOWN);
        case WM_RBUTTONDOWN:
        case WM_RBUTTONDBLCLK:  return boardPress (raw, 2, WM_RBUTTONDOWN);
        case WM_MOUSEWHEEL:     return wheelTurned (raw);
        default:                return false;
    }
}

bool EditorView::boardPress (void* raw, int button, unsigned down)
{
    // A button the app keeps for the board (its camera) wherever it is
    // pressed. With another button already down, though, it belongs to
    // whatever that one began.
    if ((placement.boardButtons & (1 << button)) == 0 || (readPointer().buttons & ~(1 << button)) != 0)
        return false;

    const auto& message = *static_cast<MSG*> (raw);
    POINT at { (int) (short) LOWORD (message.lParam), (int) (short) HIWORD (message.lParam) };
    ClientToScreen (message.hwnd, &at);
    const auto keys = (std::uintptr_t) message.wParam;

    // Out of the way first: from here on the app is what the pointer is on,
    // and the rest of the gesture (the drag, the release) goes to it by itself.
    hide();
    handToApp (down, keys, { (int) at.x, (int) at.y });
    return true;
}

bool EditorView::wheelTurned (void* raw)
{
    const auto& message = *static_cast<MSG*> (raw);
    auto* window = static_cast<HWND> (getWindowHandle());
    const auto now = juce::jmax ((juce::uint32) 1, juce::Time::getMillisecondCounter());
    const juce::Point<int> at ((int) (short) LOWORD (message.lParam), (int) (short) HIWORD (message.lParam));
    const auto keys = (std::uintptr_t) message.wParam;

    // A new run of the wheel: whose it is isn't known yet.
    if (now - wheelAt > wheelRunMs)
    {
        wheel = Wheel::untried;
        triedAt = 0;
    }

    wheelAt = now;

    if (wheel == Wheel::plugins)
        return false;

    if (triedAt != 0)
    {
        // The plugin is being given the run: this turn of it too.
        triedNotches.push_back ({ keys, at });
        return false;
    }

    // With a button down, or where the plugin has shown it has a control,
    // the wheel is the plugin's.
    gestureSpot = spotAt (at);

    if (leaving || readPointer().buttons != 0 || isControl (gestureSpot))
    {
        wheel = Wheel::plugins;
        return false;
    }

    // Anywhere else the plugin has it first, and what it then does is looked
    // at (settleWheel): if that is nothing, the turn was the board's.
    POINT corner { 0, 0 };
    ClientToScreen (window, &corner);
    RECT client {};
    GetClientRect (window, &client);
    const auto reach = juce::jmax (8, juce::roundToInt (lookReach * scale()));

    triedArea = juce::Rectangle<int> (at.x - (int) corner.x - reach, at.y - (int) corner.y - reach, reach * 2, reach * 2)
                    .getIntersection ({ 0, 0, (int) client.right, (int) client.bottom });
    triedLook = look (triedArea);
    triedChanges = changes();
    triedNotches = { { keys, at } };
    triedAt = now;
    return false;
}

void EditorView::settleWheel()
{
    triedAt = 0;
    const auto notches = triedNotches;
    triedNotches.clear();

    // It changed something of its own: there is a control under the pointer.
    if (changes() != triedChanges)
    {
        wheel = Wheel::plugins;
        rememberControl (gestureSpot);
        return;
    }

    // It looks different there now (a list scrolled, a display zoomed) — or
    // there is no telling: the plugin's.
    if (! sameLook (triedLook, look (triedArea)))
    {
        wheel = Wheel::plugins;
        return;
    }

    // The plugin did nothing with it: the run is the board's, from its first
    // turn. Out of the way, then — the page is what the rest of the run
    // turns on by itself, and what the turns the plugin was given are handed
    // to — and not up again under a pointer that hasn't moved.
    hide();
    standBack();
    asideAt = juce::jmax ((juce::uint32) 1, juce::Time::getMillisecondCounter());

    for (const auto& notch : notches)
        handToApp (WM_MOUSEWHEEL, notch.keys, notch.at);
}

void EditorView::handToApp (unsigned what, std::uintptr_t keys, juce::Point<int> onScreen)
{
    auto* appWindow = static_cast<HWND> (owner);

    if (stage == Stage::shown || ! IsWindow (appWindow))
        return;

    // With the editor out of the way, the window the system would have sent
    // it to is whatever is under the pointer now — if that is the app's.
    const POINT point { onScreen.x, onScreen.y };
    auto* target = WindowFromPoint (point);

    if (target == nullptr || GetAncestor (target, GA_ROOT) != appWindow)
        return;

    POINT inside = point;
    ScreenToClient (target, &inside);

    // (A turn of the wheel says where the pointer is on the screen; a press,
    // where in the window it is for.)
    const auto where = what == WM_MOUSEWHEEL ? MAKELPARAM (point.x, point.y) : MAKELPARAM (inside.x, inside.y);
    PostMessageW (target, what, (WPARAM) keys, where);
}

juce::Point<int> EditorView::spotAt (juce::Point<int> onScreen) const
{
    POINT corner { 0, 0 };

    if (auto* window = static_cast<HWND> (getWindowHandle()))
        ClientToScreen (window, &corner);

    // In the editor's own pixels: where a control is, whatever size the
    // editor is drawn at.
    const auto unit = juce::jmax (0.05, scale() * zoomed);
    return { juce::roundToInt ((onScreen.x - (int) corner.x) / unit),
             juce::roundToInt ((onScreen.y - (int) corner.y) / unit) };
}

bool EditorView::isControl (juce::Point<int> spot) const
{
    for (const auto& known : controls)
        if (std::abs (known.x - spot.x) <= controlReach && std::abs (known.y - spot.y) <= controlReach)
            return true;

    return false;
}

void EditorView::rememberControl (juce::Point<int> spot)
{
    if (isControl (spot))
        return;

    if (controls.size() >= controlsKept)
        controls.erase (controls.begin());

    controls.push_back (spot);
}

juce::uint32 EditorView::changes() const
{
    return changeCount != nullptr ? changeCount() : 0;
}

std::vector<juce::uint8> EditorView::look (juce::Rectangle<int> area)
{
    auto* window = static_cast<HWND> (getWindowHandle());

    if (window == nullptr || area.isEmpty())
        return {};

    RECT bounds {};
    GetClientRect (window, &bounds);

    if (bounds.right <= 0 || bounds.bottom <= 0)
        return {};

    auto screen = GetDC (nullptr);
    auto memory = CreateCompatibleDC (screen);
    auto bitmap = CreateCompatibleBitmap (screen, (int) bounds.right, (int) bounds.bottom);
    auto previous = SelectObject (memory, bitmap);
    std::vector<juce::uint8> pixels;

    // The compositor's copy of the window, as for its pictures — then only
    // the part asked about.
    if (PrintWindow (window, memory, PW_CLIENTONLY | PW_RENDERFULLCONTENT) != 0)
    {
        auto partMemory = CreateCompatibleDC (screen);
        auto part = CreateCompatibleBitmap (screen, area.getWidth(), area.getHeight());
        auto partPrevious = SelectObject (partMemory, part);
        const auto copied = BitBlt (partMemory, 0, 0, area.getWidth(), area.getHeight(),
                                    memory, area.getX(), area.getY(), SRCCOPY) != 0;
        SelectObject (partMemory, partPrevious);

        if (copied)
        {
            BITMAPINFO info {};
            info.bmiHeader.biSize = sizeof (BITMAPINFOHEADER);
            info.bmiHeader.biWidth = area.getWidth();
            info.bmiHeader.biHeight = -area.getHeight();
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;

            pixels.resize ((size_t) area.getWidth() * (size_t) area.getHeight() * 4);

            if (GetDIBits (partMemory, part, 0, (UINT) area.getHeight(), pixels.data(), &info, DIB_RGB_COLORS)
                != area.getHeight())
                pixels.clear();
        }

        DeleteObject (part);
        DeleteDC (partMemory);
    }

    SelectObject (memory, previous);
    DeleteObject (bitmap);
    DeleteDC (memory);
    ReleaseDC (nullptr, screen);
    return pixels;
}

juce::Image EditorView::capture (int maxWidth)
{
    lastUsed = juce::Time::getMillisecondCounter();
    auto* window = static_cast<HWND> (getWindowHandle());

    // A view with part of it cut away would give a picture with holes.
    if (window == nullptr || clipped)
        return {};

    RECT bounds {};
    GetClientRect (window, &bounds);
    const auto fullWidth = (int) bounds.right, fullHeight = (int) bounds.bottom;

    if (fullWidth <= 0 || fullHeight <= 0)
        return {};

    auto screen = GetDC (nullptr);
    auto memory = CreateCompatibleDC (screen);
    auto bitmap = CreateCompatibleBitmap (screen, fullWidth, fullHeight);
    auto previous = SelectObject (memory, bitmap);

    // From the compositor's copy of the window: whatever the plugin draws
    // with (GDI, Direct2D, OpenGL) is in it.
    auto taken = PrintWindow (window, memory, PW_CLIENTONLY | PW_RENDERFULLCONTENT) != 0;

    auto width = fullWidth, height = fullHeight;

    // Asked for smaller (the node is small on screen): shrunk here, so the
    // rest — telling it from the last one, packing it — is that much less.
    if (taken && maxWidth > 0 && maxWidth < fullWidth)
    {
        width = maxWidth;
        height = juce::jmax (1, juce::roundToInt ((double) fullHeight * maxWidth / fullWidth));

        auto smallMemory = CreateCompatibleDC (screen);
        auto shrunk = CreateCompatibleBitmap (screen, width, height);
        auto smallPrevious = SelectObject (smallMemory, shrunk);

        SetStretchBltMode (smallMemory, HALFTONE);
        SetBrushOrgEx (smallMemory, 0, 0, nullptr);
        taken = StretchBlt (smallMemory, 0, 0, width, height, memory, 0, 0, fullWidth, fullHeight, SRCCOPY) != 0;

        SelectObject (smallMemory, smallPrevious);
        DeleteDC (smallMemory);
        SelectObject (memory, previous);
        DeleteObject (bitmap);
        bitmap = shrunk;
    }
    else
    {
        SelectObject (memory, previous);
    }

    juce::Image image;

    if (taken)
    {
        image = juce::Image (juce::Image::RGB, width, height, false, juce::SoftwareImageType());
        auto copied = false;

        {
            juce::Image::BitmapData pixels (image, juce::Image::BitmapData::writeOnly);

            BITMAPINFO info {};
            info.bmiHeader.biSize = sizeof (BITMAPINFOHEADER);
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;   // top row first
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 24;
            info.bmiHeader.biCompression = BI_RGB;

            // Rows as Windows lays them out: blue, green, red, padded to four bytes.
            const auto rowBytes = (width * 3 + 3) & ~3;

            if (pixels.lineStride == rowBytes)
            {
                copied = GetDIBits (memory, bitmap, 0, (UINT) height, pixels.data, &info, DIB_RGB_COLORS) == height;
            }
            else
            {
                juce::HeapBlock<juce::uint8> rows ((size_t) rowBytes * (size_t) height);
                copied = GetDIBits (memory, bitmap, 0, (UINT) height, rows.getData(), &info, DIB_RGB_COLORS) == height;

                for (int y = 0; copied && y < height; ++y)
                    memcpy (pixels.getLinePointer (y), rows.getData() + (size_t) y * (size_t) rowBytes, (size_t) width * 3);
            }
        }

        if (! copied)
            image = {};
    }

    DeleteObject (bitmap);
    DeleteDC (memory);
    ReleaseDC (nullptr, screen);

    if (image.isValid())
        picturedAt = juce::jmax ((juce::uint32) 1, juce::Time::getMillisecondCounter());

    return image;
}

#else

// Other systems: the view exists, but can't be put in the app or pictured yet.
EditorView::Fit EditorView::fit (int, int)                 { return Fit::no; }
void EditorView::setZoom (double)                          {}
void EditorView::watchInput (bool)                         {}
bool EditorView::intercept (void*)                         { return false; }
bool EditorView::boardPress (void*, int, unsigned)         { return false; }
bool EditorView::wheelTurned (void*)                       { return false; }
void EditorView::settleWheel()                             {}
void EditorView::handToApp (unsigned, std::uintptr_t, juce::Point<int>) {}
juce::Point<int> EditorView::spotAt (juce::Point<int>) const { return {}; }
bool EditorView::isControl (juce::Point<int>) const        { return false; }
void EditorView::rememberControl (juce::Point<int>)        {}
juce::uint32 EditorView::changes() const                   { return 0; }
std::vector<juce::uint8> EditorView::look (juce::Rectangle<int>) { return {}; }
void EditorView::conceal (bool)                            {}
void EditorView::standBack()                               {}
void EditorView::giveBackKeyboard()                        {}
void EditorView::park()                                    { stage = Stage::parked; }
void EditorView::stayWith (std::uint32_t)                  {}
bool EditorView::place (std::uint32_t, const Placement&)   { return false; }
juce::RectangleList<int> EditorView::shownParts() const    { return {}; }
bool EditorView::applyPlacement()                          { return false; }
void EditorView::show()                                    {}
void EditorView::hide()                                    {}
void EditorView::timerCallback()                           { stopTimer(); }
juce::Image EditorView::capture (int)                       { return {}; }

#endif

} // namespace refthing
