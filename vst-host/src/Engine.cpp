#include "Engine.h"

#include <algorithm>
#include <cmath>

namespace refthing
{

namespace
{

/** A plugin's saved state past this size isn't kept (it is stored with the
    board, and goes into every copy of it). */
constexpr size_t stateLimit = 32 * 1024 * 1024;

/** How long a plugin must have been left alone before its state is saved:
    between one and two of these. */
constexpr int settleMs = 4000;

/** A plugin's editor needs this long, once made, before a picture of it is
    worth taking (it has drawn nothing yet). */
constexpr juce::uint32 firstPictureMs = 350;

/** An editor shown in the app is closed once nobody has asked for a picture
    of it for this long (its node scrolled out of sight, or the board closed):
    an open editor costs the plugin drawing time. */
constexpr juce::uint32 idleViewMs = 20000;

/** How good the pictures of an editor are (JPEG, 0 to 1). */
constexpr float pictureQuality = 0.9f;

/** FNV-1a: tells one state from another, nothing more. */
juce::int64 fingerprint (const juce::MemoryBlock& data)
{
    juce::uint64 hash = 14695981039346656037ull;

    for (const auto byte : data)
        hash = (hash ^ (juce::uint8) byte) * 1099511628211ull;

    return (juce::int64) hash;
}

/** Tells one picture from another (the same mixing, eight bytes at a time:
    a picture is megabytes, taken several times a second). */
juce::String fingerprint (const juce::Image& image)
{
    const juce::Image::BitmapData pixels (image, juce::Image::BitmapData::readOnly);
    const auto rowBytes = (size_t) pixels.width * (size_t) pixels.pixelStride;
    juce::uint64 hash = 14695981039346656037ull ^ ((juce::uint64) pixels.width << 32) ^ (juce::uint64) pixels.height;

    for (int y = 0; y < pixels.height; ++y)
    {
        const auto* row = pixels.getLinePointer (y);
        size_t x = 0;

        for (; x + 8 <= rowBytes; x += 8)
        {
            juce::uint64 word;
            memcpy (&word, row + x, 8);
            hash = (hash ^ word) * 1099511628211ull;
        }

        for (; x < rowBytes; ++x)
            hash = (hash ^ row[x]) * 1099511628211ull;
    }

    return juce::String::toHexString ((juce::int64) hash);
}

juce::Rectangle<int> rectangleFrom (const juce::var& value)
{
    if (const auto* numbers = value.getArray(); numbers != nullptr && numbers->size() == 4)
        return { (int) (*numbers)[0], (int) (*numbers)[1],
                 juce::jmax (0, (int) (*numbers)[2]), juce::jmax (0, (int) (*numbers)[3]) };

    return {};
}

/** How a plugin is named on a board: its format and class id — the same on
    any machine that has it installed, wherever its file is. Never a path. */
juce::String pluginUid (const juce::PluginDescription& description)
{
    return description.pluginFormatName + "-" + juce::String::toHexString (description.uniqueId);
}

/** What a scan knows of a plugin. Not its channel counts: a scan doesn't
    open the plugin, so those are only known once it is loaded. `file` is the
    name of the file it is in (a plugin dropped on a board is found by it),
    never where that file is. */
juce::var describePlugin (const juce::PluginDescription& description)
{
    return object ({ { "uid", pluginUid (description) },
                     { "name", description.name },
                     { "vendor", description.manufacturerName },
                     { "version", description.version },
                     { "category", description.category },
                     { "instrument", description.isInstrument },
                     { "file", juce::File::createFileWithoutCheckingPath (description.fileOrIdentifier).getFileName() } });
}

juce::File pluginListFile (const juce::File& folder)   { return folder.getChildFile ("plugins.xml"); }

/** The plugin files the last scan looked through (Engine::pluginFiles). */
juce::File pluginsSeenFile (const juce::File& folder)  { return folder.getChildFile ("plugins-seen.txt"); }

/** Where states wait for the server to take them (it deletes each one). */
juce::File stateFolder (const juce::File& folder)      { return folder.getChildFile ("state"); }

/** JUCE's "dead man's pedal": the plugin being scanned is written here first,
    so a plugin that takes the host down with it is skipped by the next scan. */
juce::File scanCrashFile (const juce::File& folder)    { return folder.getChildFile ("scan-in-progress.txt"); }

} // namespace

//==============================================================================
/** A plugin's editor in a window of its own, for where it can't be shown in
    the app (RefThing open in a browser) or is wanted beside it. The plugin
    draws itself; one with no editor (or whose editor won't open) gets JUCE's
    generic one, a control per parameter. */
class EditorWindow final : public juce::DocumentWindow
{
public:
    EditorWindow (const juce::String& title, juce::AudioProcessor& processor, int cascade, std::function<void()> closed)
        : DocumentWindow (title, juce::Colours::darkgrey, DocumentWindow::minimiseButton | DocumentWindow::closeButton),
          onClosed (std::move (closed))
    {
        setUsingNativeTitleBar (true);

        juce::AudioProcessorEditor* editor = processor.hasEditor() ? processor.createEditorIfNeeded() : nullptr;

        if (editor == nullptr)
        {
            editor = new juce::GenericAudioProcessorEditor (processor);
            generic = true;
        }

        setResizable (editor->isResizable(), false);
        setContentOwned (editor, true);

        // RefThing is often pinned on top; a plugin window under it would be lost.
        setAlwaysOnTop (true);
        centreWithSize (getWidth(), getHeight());
        setTopLeftPosition (getX() + cascade * 28, juce::jmax (0, getY() + cascade * 28));
        setVisible (true);
        toFront (true);

        // One of the host's own: never taken for a window a plugin opened.
        markEditorWindow (getWindowHandle());
    }

    ~EditorWindow() override
    {
        // The editor goes before the plugin it belongs to.
        clearContentComponent();
    }

    void closeButtonPressed() override
    {
        if (onClosed != nullptr)
            onClosed();
    }

    bool generic = false;

private:
    std::function<void()> onClosed;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (EditorWindow)
};

//==============================================================================
struct Engine::Scan
{
    Scan (juce::KnownPluginList& list, juce::AudioPluginFormat& format, const juce::File& crashFile,
          juce::String filesThere, juce::var replyTo)
        : scanner (list, format, format.getDefaultLocationsToSearch(), true, crashFile),
          files (std::move (filesThere)),
          id (std::move (replyTo))
    {
    }

    juce::PluginDirectoryScanner scanner;
    juce::String files;   // what was in the folders when it began
    juce::var id;
};

//==============================================================================
Engine::Engine (Protocol& protocolToUse, const juce::File& dataFolder)
    : protocol (protocolToUse), folder (dataFolder)
{
    folder.createDirectory();

    // Whatever an earlier run left behind was never collected.
    stateFolder (folder).deleteRecursively();
    stateFolder (folder).createDirectory();

    formats.addFormat (std::make_unique<juce::VST3PluginFormat>());
    vst3 = formats.getFormat (0);

    if (const auto saved = juce::parseXML (pluginListFile (folder)))
        known.recreateFromXml (*saved);

    seen = pluginsSeenFile (folder).loadFileAsString();

    graph.setPlayConfigDetails (0, 2, sampleRate, blockSize);
    outputNode = graph.addNode (std::make_unique<Graph::AudioGraphIOProcessor> (Graph::AudioGraphIOProcessor::audioOutputNode));
    midiNode = graph.addNode (std::make_unique<Graph::AudioGraphIOProcessor> (Graph::AudioGraphIOProcessor::midiInputNode));
    midiIn.reset (sampleRate);

    devices.addAudioCallback (this);
    devices.addMidiInputDeviceCallback ({}, this);

    // A keyboard plugged in while plugins are loaded plays them too.
    midiDevicesChanged = juce::MidiDeviceListConnection::make ([this]
    {
        if (midiEnabled)
            setMidiInputsEnabled (true);
    });

    startTimer (settleMs);
}

Engine::~Engine()
{
    shutDown();
    masterReference.clear();
}

void Engine::shutDown()
{
    if (finished)
        return;

    finished = true;
    stopTimer();
    scan.reset();

    for (auto& slot : slots)
        unload (*slot);

    slots.clear();

    setMidiInputsEnabled (false);
    devices.removeMidiInputDeviceCallback ({}, this);
    devices.removeAudioCallback (this);
    devices.closeAudioDevice();

    graph.clear();
    outputNode = nullptr;
    midiNode = nullptr;
}

//==============================================================================
void Engine::enqueue (std::function<void()> task)
{
    queue.push_back (std::move (task));

    if (busy)
        return;

    busy = true;

    while (! queue.empty())
    {
        const auto next = std::move (queue.front());
        queue.pop_front();
        next();
    }

    busy = false;
}

void Engine::handle (const juce::var& message)
{
    enqueue ([this, message] { run (message); });
}

void Engine::quit()
{
    enqueue ([this]
    {
        shutDown();
        juce::MessageManager::getInstance()->stopDispatchLoop();
    });
}

void Engine::run (const juce::var& message)
{
    const auto id = message["id"];
    const auto command = message["cmd"].toString();

    if (finished)
        return fail (id, "The host is shutting down");

    if (command == "hello")
        return reply (id, object ({ { "version", REFTHING_VST_HOST_VERSION },
                                    { "juce", juce::SystemStats::getJUCEVersion() },
                                    { "max_plugins", maxPlugins } }));

    if (command == "plugins")       return reply (id, plugins());
    if (command == "scan")          return startScan (id);
    if (command == "folder")        return reply (id, pluginFolder());
    if (command == "devices")       return reply (id, listDevices());
    if (command == "set_device")    return reply (id, setDevice (message));
    if (command == "set_graph")     return reply (id, setGraph (message));
    if (command == "open_editor")   return reply (id, openEditor (message["node"].toString()));
    if (command == "editor_frame")  return reply (id, editorFrame (message));
    if (command == "place_editor")  return reply (id, placeEditor (message));
    if (command == "note")          return reply (id, playNote (message));

    if (command == "park_editor")
    {
        parkEditor (message["node"].toString());
        return reply (id, object ({}));
    }

    if (command == "close_editor")
    {
        closeEditor (message["node"].toString());
        return reply (id, object ({}));
    }

    if (command == "quit")
    {
        shutDown();
        reply (id, object ({}));
        juce::MessageManager::getInstance()->stopDispatchLoop();
        return;
    }

    fail (id, "Unknown command: " + command);
}

void Engine::reply (const juce::var& id, juce::var fields)
{
    if (auto* result = fields.getDynamicObject())
    {
        result->setProperty ("id", id);
        result->setProperty ("ok", ! result->hasProperty ("error"));
    }

    protocol.send (fields);
}

void Engine::fail (const juce::var& id, const juce::String& error)
{
    reply (id, object ({ { "error", error } }));
}

//==============================================================================
juce::var Engine::plugins() const
{
    juce::Array<juce::var> list, skipped;

    for (const auto& type : known.getTypes())
        list.add (describePlugin (type));

    for (const auto& file : known.getBlacklistedFiles())
        skipped.add (file);

    // Plugins came or went since the folders were last looked through: the
    // list is to be scanned again. (Looking at the folders opens no plugin.)
    const auto scanned = pluginListFile (folder).existsAsFile();

    return object ({ { "plugins", list },
                     { "skipped", skipped },
                     { "scanned", scanned },
                     { "stale", scanned && scan == nullptr && pluginFiles() != seen } });
}

/** Every plugin file in the system's VST3 folders, with when it last changed:
    what a scan looks through. Two of these that differ mean a plugin was
    installed, removed or replaced. */
juce::String Engine::pluginFiles() const
{
    auto files = vst3->searchPathsForPlugins (vst3->getDefaultLocationsToSearch(), true, false);
    files.sort (false);

    juce::String listing;

    for (const auto& file : files)
        listing << file << '\t' << juce::File (file).getLastModificationTime().toMilliseconds() << '\n';

    return listing;
}

/** The folder the app shows as where plugins live: the system-wide VST3
    folder — where installers put them, and the last place the scan looks —
    or, where there is none, the nearest one before it. None at all: one is
    made (the user's own can be, without asking for rights). */
juce::var Engine::pluginFolder() const
{
    const auto places = vst3->getDefaultLocationsToSearch();

    for (int i = places.getNumPaths(); --i >= 0;)
        if (places[i].isDirectory())
            return object ({ { "folder", places[i].getFullPathName() } });

    for (int i = places.getNumPaths(); --i >= 0;)
        if (places[i].createDirectory().wasOk())
            return object ({ { "folder", places[i].getFullPathName() } });

    return object ({ { "error", "There is no VST3 folder, and none could be made" } });
}

void Engine::startScan (const juce::var& id)
{
    if (scan != nullptr)
        return fail (id, "A scan is already running");

    scan = std::make_unique<Scan> (known, *vst3, scanCrashFile (folder), pluginFiles(), id);
    continueScan();
}

void Engine::continueScan()
{
    if (scan == nullptr)
        return;

    // Said before the plugin is touched: if it takes the host down, the
    // server knows which one did.
    if (const auto file = scan->scanner.getNextPluginFileThatWillBeScanned(); file.isNotEmpty())
        protocol.send (object ({ { "event", "scanning" },
                                 { "file", file },
                                 { "progress", scan->scanner.getProgress() } }));

    juce::String name;

    if (scan->scanner.scanNextFile (true, name))
    {
        // One plugin a turn of the message loop, so open editors stay alive
        // and commands get in between.
        juce::MessageManager::callAsync ([weak = juce::WeakReference<Engine> (this)]
        {
            if (auto* engine = weak.get())
                engine->enqueue ([engine] { engine->continueScan(); });
        });

        return;
    }

    // Uninstalled since the last scan.
    for (const auto& type : known.getTypes())
        if (! formats.doesPluginStillExist (type))
            known.removeType (type);

    savePluginList();

    // What this scan saw, as it began: a plugin that arrived while it ran
    // leaves the list stale, and is found by the next one.
    seen = scan->files;
    pluginsSeenFile (folder).replaceWithText (seen, false, false, "\n");

    const auto id = scan->id;
    scan.reset();
    reply (id, plugins());
}

void Engine::savePluginList() const
{
    if (const auto xml = known.createXml())
        xml->writeTo (pluginListFile (folder));
}

std::unique_ptr<juce::PluginDescription> Engine::findPlugin (const juce::String& uid) const
{
    for (const auto& type : known.getTypes())
        if (pluginUid (type) == uid)
            return std::make_unique<juce::PluginDescription> (type);

    return nullptr;
}

//==============================================================================
juce::AudioIODeviceType* Engine::deviceType()
{
    // The first type is the platform's own (on Windows: "Windows Audio",
    // WASAPI in shared mode — the driver every machine has).
    return devices.getAvailableDeviceTypes().getFirst();
}

juce::var Engine::deviceStatus()
{
    if (auto* device = devices.getCurrentAudioDevice())
        return object ({ { "name", device->getName() },
                         { "sample_rate", device->getCurrentSampleRate() },
                         { "buffer_size", device->getCurrentBufferSizeSamples() },
                         { "peak", peak.exchange (0.0f) } });

    return {};
}

juce::var Engine::listDevices()
{
    juce::Array<juce::var> outputs, midiInputs;

    if (auto* type = deviceType())
    {
        type->scanForDevices();

        for (const auto& name : type->getDeviceNames (false))
            outputs.add (name);
    }

    for (const auto& device : juce::MidiInput::getAvailableDevices())
        midiInputs.add (device.name);

    auto result = object ({ { "outputs", outputs },
                            { "output", wantedOutput.isEmpty() ? juce::var() : juce::var (wantedOutput) },
                            { "device", deviceStatus() },
                            { "midi_inputs", midiInputs } });

    if (deviceError.isNotEmpty())
        result.getDynamicObject()->setProperty ("device_error", deviceError);

    return result;
}

juce::var Engine::setDevice (const juce::var& message)
{
    wantedOutput = message["output"].isString() ? message["output"].toString() : juce::String();

    // Playing already: move to the new device now.
    if (devices.getCurrentAudioDevice() != nullptr)
    {
        devices.closeAudioDevice();
        deviceError = openDevice();
    }

    return listDevices();
}

juce::String Engine::openDevice()
{
    if (devices.getCurrentAudioDevice() != nullptr)
        return {};

    auto* type = deviceType();

    if (type == nullptr)
        return "This computer has no audio driver RefThing can use";

    type->scanForDevices();
    const auto names = type->getDeviceNames (false);

    if (names.isEmpty())
        return "No audio output device is connected";

    const auto fallback = names[juce::jlimit (0, names.size() - 1, type->getDefaultDeviceIndex (false))];
    const auto missing = wantedOutput.isNotEmpty() && ! names.contains (wantedOutput);

    juce::AudioDeviceManager::AudioDeviceSetup setup;
    setup.outputDeviceName = wantedOutput.isEmpty() || missing ? fallback : wantedOutput;
    setup.inputDeviceName = {};
    setup.useDefaultInputChannels = false;
    setup.inputChannels.clear();

    juce::String error;

    if (! devicesStarted)
    {
        devicesStarted = true;
        error = devices.initialise (0, 2, nullptr, false, {}, &setup);
    }
    else
    {
        error = devices.setAudioDeviceSetup (setup, true);
    }

    if (error.isNotEmpty())
        return error;

    return missing ? wantedOutput + " isn't connected; playing to " + setup.outputDeviceName : juce::String();
}

void Engine::closeDevice()
{
    setMidiInputsEnabled (false);
    devices.closeAudioDevice();
}

void Engine::setMidiInputsEnabled (bool enabled)
{
    // Every MIDI input plays the loaded instruments — and only while there
    // are plugins: an open MIDI port can keep other programs out of it.
    midiEnabled = enabled;

    for (const auto& device : juce::MidiInput::getAvailableDevices())
        if (devices.isMidiInputDeviceEnabled (device.identifier) != enabled)
            devices.setMidiInputDeviceEnabled (device.identifier, enabled);
}

//==============================================================================
void Engine::audioDeviceAboutToStart (juce::AudioIODevice* device)
{
    sampleRate = device->getCurrentSampleRate();
    blockSize = device->getCurrentBufferSizeSamples();

    buffer.setSize (2, juce::jmax (blockSize, 1) * 2);
    midiIn.reset (sampleRate);

    graph.releaseResources();
    graph.setPlayConfigDetails (0, 2, sampleRate, blockSize);
    graph.prepareToPlay (sampleRate, blockSize);
}

void Engine::audioDeviceStopped()
{
    graph.releaseResources();
}

void Engine::audioDeviceIOCallbackWithContext (const float* const*, int,
                                               float* const* outputs, int numOutputs, int numSamples,
                                               const juce::AudioIODeviceCallbackContext&)
{
    const juce::ScopedNoDenormals noDenormals;

    buffer.setSize (2, numSamples, false, false, true);
    buffer.clear();
    midi.clear();
    midiIn.removeNextBlockOfMessages (midi, numSamples);

    {
        const juce::ScopedLock lock (graph.getCallbackLock());

        if (! graph.isSuspended())
            graph.processBlock (buffer, midi);
    }

    auto loudest = 0.0f;

    for (int channel = 0; channel < numOutputs; ++channel)
    {
        auto* target = outputs[channel];

        if (target == nullptr)
            continue;

        if (channel >= buffer.getNumChannels())
        {
            juce::FloatVectorOperations::clear (target, numSamples);
            continue;
        }

        // Whatever a plugin does, the speakers get a sane signal: nothing
        // past full scale, and silence instead of a NaN.
        const auto* source = buffer.getReadPointer (channel);

        for (int i = 0; i < numSamples; ++i)
        {
            target[i] = std::isfinite (source[i]) ? juce::jlimit (-1.0f, 1.0f, source[i]) : 0.0f;
            loudest = juce::jmax (loudest, std::abs (target[i]));
        }
    }

    if (loudest > peak.load (std::memory_order_relaxed))
        peak.store (loudest, std::memory_order_relaxed);
}

void Engine::handleIncomingMidiMessage (juce::MidiInput*, const juce::MidiMessage& message)
{
    midiIn.addMessageToQueue (message);
}

void Engine::timerCallback()
{
    // Skipped while something is running: the next tick is soon enough.
    if (! busy && ! finished)
        enqueue ([this] { saveSettledStates(); });
}

void Engine::saveSettledStates()
{
    // A plugin's state goes to the server once it has stopped changing (a
    // knob being turned is saved when it comes to rest, not on the way).
    for (auto& slot : slots)
    {
        if (slot->node == nullptr)
            continue;

        if (slot->changes.changed.exchange (false))
        {
            slot->settling = true;
        }
        else if (slot->settling)
        {
            slot->settling = false;
            sendState (*slot);
        }
    }

    closeIdleViews();
}

void Engine::closeIdleViews()
{
    const auto now = juce::Time::getMillisecondCounter();

    for (auto& slot : slots)
        if (slot->view != nullptr && ! slot->view->isPlaced() && now - slot->view->lastUsed > idleViewMs)
            slot->view.reset();
}

//==============================================================================
Engine::Slot* Engine::slotFor (const juce::String& id)
{
    for (auto& slot : slots)
        if (slot != nullptr && slot->id == id)
            return slot.get();

    return nullptr;
}

juce::var Engine::describe (const Slot& slot) const
{
    auto result = object ({ { "id", slot.id },
                            { "status", slot.status },
                            { "name", slot.name },
                            { "instrument", slot.instrument },
                            { "inputs", slot.inputs },
                            { "outputs", slot.outputs },
                            { "editor", slot.hasEditor },
                            { "open", slot.window != nullptr } });   // in a window of its own

    if (slot.error.isNotEmpty())
        result.getDynamicObject()->setProperty ("error", slot.error);

    return result;
}

void Engine::load (Slot& slot, const juce::String& stateFile)
{
    slot.error = {};
    const auto description = findPlugin (slot.uid);

    if (description == nullptr)
    {
        slot.status = "missing";
        return;
    }

    // Said first: if the plugin takes the host down, the server knows whose
    // node it was and won't load it again.
    protocol.send (object ({ { "event", "loading" }, { "node", slot.id } }));

    juce::String error;
    auto instance = formats.createPluginInstance (*description, sampleRate, blockSize, error);

    if (instance == nullptr)
    {
        slot.status = "failed";
        slot.error = error.isNotEmpty() ? error : juce::String ("The plugin didn't open");
        return;
    }

    if (juce::File::isAbsolutePath (stateFile))
    {
        const juce::File file (stateFile);
        juce::MemoryBlock saved;

        if (file.getSize() <= (juce::int64) stateLimit && file.loadFileAsData (saved) && ! saved.isEmpty())
            instance->setStateInformation (saved.getData(), (int) saved.getSize());
    }

    slot.name = description->name;
    slot.instrument = description->isInstrument;
    slot.inputs = instance->getMainBusNumInputChannels();
    slot.outputs = instance->getMainBusNumOutputChannels();
    slot.hasEditor = instance->hasEditor();

    // Where it stands now is what the board already holds: only what
    // changes from here is sent back.
    juce::MemoryBlock current;
    instance->getStateInformation (current);
    slot.savedState = fingerprint (current);
    slot.settling = false;
    slot.changes.changed = false;

    instance->addListener (&slot.changes);
    slot.node = graph.addNode (std::move (instance), std::nullopt, Graph::UpdateKind::async);

    if (slot.node == nullptr)
    {
        slot.status = "failed";
        slot.error = "The plugin couldn't join the audio graph";
        return;
    }

    slot.status = "loaded";
}

void Engine::unload (Slot& slot)
{
    if (slot.node == nullptr)
        return;

    // The editors go first: one that was resized for the app is its own
    // size again before the plugin's state is taken.
    slot.window.reset();
    slot.view.reset();
    sendState (slot);
    slot.node->getProcessor()->removeListener (&slot.changes);

    // Rebuilt at once: the audio thread has let go of the plugin before the
    // last reference to it (ours) goes.
    graph.removeNode (slot.node->nodeID);
    slot.node = nullptr;
}

void Engine::sendState (Slot& slot)
{
    if (slot.node == nullptr)
        return;

    juce::MemoryBlock data;
    slot.node->getProcessor()->getStateInformation (data);

    if (data.isEmpty() || data.getSize() > stateLimit)
        return;

    const auto hash = fingerprint (data);

    if (hash == slot.savedState)
        return;

    // As a file the server takes (megabytes don't belong in a message).
    const auto file = stateFolder (folder).getChildFile (juce::String (++statesWritten) + ".state");

    if (! file.replaceWithData (data.getData(), data.getSize()))
        return;

    slot.savedState = hash;
    protocol.send (object ({ { "event", "state" }, { "node", slot.id }, { "file", file.getFullPathName() } }));
}

//==============================================================================
juce::var Engine::setGraph (const juce::var& message)
{
    const auto limit = juce::jlimit (1, maxPlugins, (int) message.getProperty ("limit", maxPlugins));
    const auto* wanted = message["nodes"].getArray();

    const auto isWanted = [wanted] (const Slot& slot)
    {
        if (wanted != nullptr)
            for (const auto& node : *wanted)
                if (node["id"].toString() == slot.id && node["uid"].toString() == slot.uid)
                    return true;

        return false;
    };

    // Let go of what is no longer asked for (its state goes back first).
    for (auto& slot : slots)
        if (! isWanted (*slot))
            unload (*slot);

    // The device before any new plugin: they are made at its rate.
    const auto anyWanted = wanted != nullptr && ! wanted->isEmpty();
    deviceError = anyWanted ? openDevice() : juce::String();

    std::vector<std::unique_ptr<Slot>> next;
    int loaded = 0;

    if (wanted != nullptr)
    {
        for (const auto& node : *wanted)
        {
            const auto id = node["id"].toString();
            const auto uid = node["uid"].toString();
            const auto repeated = std::any_of (next.begin(), next.end(), [&id] (const auto& other) { return other->id == id; });

            if (id.isEmpty() || repeated)
                continue;

            std::unique_ptr<Slot> slot;

            for (auto& existing : slots)
            {
                if (existing != nullptr && existing->id == id && existing->uid == uid)
                {
                    slot = std::move (existing);
                    break;
                }
            }

            if (slot == nullptr)
            {
                slot = std::make_unique<Slot>();
                slot->id = id;
                slot->uid = uid;
            }

            if (slot->node != nullptr)
            {
                // Already running: it stays, unless the limit came down.
                if (loaded < limit)
                {
                    ++loaded;
                }
                else
                {
                    unload (*slot);
                    slot->status = "over_limit";
                }
            }
            else if (slot->status == "failed" && ! (bool) node["retry"])
            {
                // It failed to open once; not again until asked.
            }
            else if (loaded >= limit)
            {
                slot->status = "over_limit";
                slot->error = {};
            }
            else
            {
                load (*slot, node["state_file"].toString());

                if (slot->node != nullptr)
                    ++loaded;
            }

            next.push_back (std::move (slot));
        }
    }

    slots = std::move (next);
    rewire (message["links"]);

    if (loaded > 0)
        setMidiInputsEnabled (true);
    else
        closeDevice();

    juce::Array<juce::var> nodes;

    for (const auto& slot : slots)
        nodes.add (describe (*slot));

    auto result = object ({ { "nodes", nodes }, { "device", deviceStatus() } });

    if (deviceError.isNotEmpty())
        result.getDynamicObject()->setProperty ("device_error", deviceError);

    return result;
}

void Engine::rewire (const juce::var& links)
{
    for (const auto& connection : graph.getConnections())
        graph.removeConnection (connection, Graph::UpdateKind::async);

    juce::StringArray feeding;   // nodes whose sound goes into another plugin

    if (const auto* list = links.getArray())
    {
        for (const auto& link : *list)
        {
            auto* from = slotFor (link["from"].toString());
            auto* to = slotFor (link["to"].toString());

            if (from == nullptr || to == nullptr || from == to || from->node == nullptr || to->node == nullptr)
                continue;

            // An instrument has no input; neither end can be without audio.
            if (from->outputs <= 0 || to->inputs <= 0 || to->instrument)
                continue;

            // Never a loop.
            if (graph.isAnInputTo (to->node->nodeID, from->node->nodeID))
                continue;

            connectAudio (from->node->nodeID, from->outputs, to->node->nodeID, to->inputs);
            feeding.addIfNotAlreadyThere (from->id);
        }
    }

    for (const auto& slot : slots)
    {
        if (slot->node == nullptr)
            continue;

        if (slot->node->getProcessor()->acceptsMidi())
            graph.addConnection ({ { midiNode->nodeID, Graph::midiChannelIndex },
                                   { slot->node->nodeID, Graph::midiChannelIndex } },
                                 Graph::UpdateKind::async);

        // The end of a chain is what plays to the audio device.
        if (slot->outputs > 0 && ! feeding.contains (slot->id))
            connectAudio (slot->node->nodeID, slot->outputs, outputNode->nodeID, 2);
    }

    graph.rebuild();
}

void Engine::connectAudio (Graph::NodeID from, int fromChannels, Graph::NodeID to, int toChannels)
{
    // Stereo throughout; a mono end is shared by both sides.
    for (int side = 0; side < 2; ++side)
        graph.addConnection ({ { from, juce::jmin (side, fromChannels - 1) },
                               { to, juce::jmin (side, toChannels - 1) } },
                             Graph::UpdateKind::async);
}

//==============================================================================
juce::var Engine::openEditor (const juce::String& id)
{
    auto* slot = slotFor (id);

    if (slot == nullptr || slot->node == nullptr)
        return object ({ { "error", "That plugin isn't loaded" } });

    // One editor to a plugin: out of the app, into the window.
    slot->view.reset();

    if (slot->window == nullptr)
    {
        const auto open = (int) std::count_if (slots.begin(), slots.end(),
                                               [] (const auto& other) { return other->window != nullptr; });

        slot->window = std::make_unique<EditorWindow> (
            slot->name, *slot->node->getProcessor(), open,
            [weak = juce::WeakReference<Engine> (this), id]
            {
                // Not from inside the window's own callback.
                juce::MessageManager::callAsync ([weak, id]
                {
                    if (auto* engine = weak.get())
                        engine->enqueue ([engine, id] { engine->closeEditor (id); });
                });
            });
    }
    else
    {
        slot->window->setMinimised (false);
        slot->window->toFront (true);
    }

    return object ({ { "generic", slot->window->generic } });
}

void Engine::closeEditor (const juce::String& id)
{
    auto* slot = slotFor (id);

    if (slot == nullptr || (slot->window == nullptr && slot->view == nullptr))
        return;

    const auto hadWindow = slot->window != nullptr;
    slot->window.reset();
    slot->view.reset();
    sendState (*slot);

    if (hadWindow)
        protocol.send (object ({ { "event", "editor_closed" }, { "node", id } }));
}

//==============================================================================
/** What the app is told of an editor shown in it: its own size in logical
    pixels, physical pixels to one of them, how much larger than that the
    plugin is drawing it now, and whether it is in the app's window. */
static juce::var describeEditor (const EditorView& view)
{
    const auto size = view.naturalSize();

    return object ({ { "w", size.x },
                     { "h", size.y },
                     { "scale", view.scale() },
                     { "zoom", view.zoom() },
                     { "fixed", view.isFixed() },
                     { "generic", view.generic },
                     { "placed", view.isPlaced() },
                     { "shown", view.isShown() } });
}

EditorView& Engine::viewFor (Slot& slot)
{
    if (slot.view == nullptr)
    {
        slot.view = std::make_unique<EditorView> (*slot.node->getProcessor());

        // (The slot outlives its view.)
        slot.view->changeCount = [flag = &slot.changes] { return flag->count.load(); };

        // The pointer came onto the editor in the app, left it, or pressed
        // a button on it: the app is told.
        slot.view->onEvent = [this, id = slot.id] (const juce::String& what, int button)
        {
            auto event = object ({ { "event", "editor" }, { "node", id }, { "state", what } });

            if (button >= 0)
                event.getDynamicObject()->setProperty ("button", button);

            protocol.send (event);
        };
    }

    return *slot.view;
}

juce::var Engine::editorFrame (const juce::var& message)
{
    auto* slot = slotFor (message["node"].toString());

    if (slot == nullptr || slot->node == nullptr)
        return object ({ { "error", "That plugin isn't loaded" } });

    // In a window of its own: nothing to show in the app.
    if (slot->window != nullptr)
        return object ({ { "windowed", true } });

    auto& view = viewFor (*slot);

    // On the app's screen, so it is drawn at the scale it will have there.
    if (const auto process = (juce::int64) message.getProperty ("process", 0); process > 0)
        view.stayWith ((std::uint32_t) process);

    auto result = describeEditor (view);
    auto* fields = result.getDynamicObject();

    const auto maxWidth = juce::jlimit (0, 16384, (int) message.getProperty ("width", 0));
    const auto image = view.age() < firstPictureMs ? juce::Image() : view.capture (maxWidth);

    if (! image.isValid())
    {
        fields->setProperty ("pending", true);
        return result;
    }

    const auto hash = fingerprint (image);
    fields->setProperty ("hash", hash);

    // The picture the asker already has.
    if (hash == message["after"].toString())
    {
        fields->setProperty ("unchanged", true);
        return result;
    }

    juce::MemoryOutputStream encoded;
    juce::JPEGImageFormat jpeg;
    jpeg.setQuality (pictureQuality);

    if (! jpeg.writeImageToStream (image, encoded))
    {
        fields->removeProperty ("hash");
        fields->setProperty ("pending", true);
        return result;
    }

    fields->setProperty ("jpeg", juce::Base64::toBase64 (encoded.getData(), encoded.getDataSize()));
    return result;
}

juce::var Engine::placeEditor (const juce::var& message)
{
    auto* slot = slotFor (message["node"].toString());

    if (slot == nullptr || slot->node == nullptr)
        return object ({ { "error", "That plugin isn't loaded" } });

    if (slot->window != nullptr)
        return object ({ { "placed", false }, { "windowed", true } });

    Placement where;
    where.x = (int) message["x"];
    where.y = (int) message["y"];
    where.visible = rectangleFrom (message["visible"]);

    if (const auto* holes = message["holes"].getArray())
        for (const auto& hole : *holes)
            if (const auto area = rectangleFrom (hole); ! area.isEmpty())
                where.holes.push_back (area);

    // The mouse buttons the app keeps for the board, even on the editor.
    where.boardButtons = (int) message.getProperty ("board_buttons", 0) & 0b111;

    auto& view = viewFor (*slot);
    const auto process = (std::uint32_t) (juce::int64) message["process"];

    // On the app's screen first: the size asked for is in its pixels.
    view.stayWith (process);

    // The size the node shows the editor at: the plugin draws it that size.
    const auto fits = view.fit ((int) message.getProperty ("width", 0), (int) message.getProperty ("height", 0));

    if (fits != EditorView::Fit::yes)
        view.park();

    const auto placed = fits == EditorView::Fit::yes && view.place (process, where);

    auto result = describeEditor (view);
    auto* fields = result.getDynamicObject();
    fields->setProperty ("placed", placed);

    if (fits == EditorView::Fit::pending)
        fields->setProperty ("pending", true);

    return result;
}

void Engine::parkEditor (const juce::String& id)
{
    if (auto* slot = slotFor (id); slot != nullptr && slot->view != nullptr)
        slot->view->park();
}

juce::var Engine::playNote (const juce::var& message)
{
    const auto note = juce::jlimit (0, 127, (int) message.getProperty ("note", 60));
    const auto velocity = juce::jlimit (0.0f, 1.0f, (float) (double) message.getProperty ("velocity", 0.8));
    const auto length = juce::jlimit (20, 5000, (int) message.getProperty ("ms", 400));

    const auto queue = [this] (juce::MidiMessage midiMessage)
    {
        midiMessage.setTimeStamp (juce::Time::getMillisecondCounterHiRes() * 0.001);
        midiIn.addMessageToQueue (midiMessage);
    };

    queue (juce::MidiMessage::noteOn (1, note, velocity));

    // Only the MIDI queue is touched (it has its own lock): no need to wait
    // for a turn.
    juce::Timer::callAfterDelay (length, [weak = juce::WeakReference<Engine> (this), queue, note]
    {
        if (weak != nullptr && ! weak->finished)
            queue (juce::MidiMessage::noteOff (1, note));
    });

    return object ({});
}

} // namespace refthing
