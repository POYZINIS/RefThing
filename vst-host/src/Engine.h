#pragma once

#include "EditorView.h"
#include "Protocol.h"

#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_audio_processors/juce_audio_processors.h>

#include <atomic>
#include <deque>
#include <functional>
#include <memory>
#include <vector>

namespace refthing
{

/** The most plugins the host ever runs at once, whatever it is asked for. */
inline constexpr int maxPlugins = 10;

class EditorWindow;

/**
    Everything the host does: the list of installed VST3 plugins, the audio
    graph they run in, the audio device it plays to, and their editors.

    All of it lives on the message thread; only the audio callback and the
    MIDI callback run elsewhere.
*/
class Engine final : private juce::AudioIODeviceCallback,
                     private juce::MidiInputCallback,
                     private juce::Timer
{
public:
    Engine (Protocol&, const juce::File& dataFolder);
    ~Engine() override;

    /** Runs one command and replies to it (a scan replies when it ends). */
    void handle (const juce::var& message);

    /** Shuts down and ends the message loop, once what is running is done. */
    void quit();

    /** Hands every plugin's unsaved state to the server and lets go of the
        plugins, their windows and the device. Safe to call twice. */
    void shutDown();

private:
    using Graph = juce::AudioProcessorGraph;

    /** One thing at a time. A plugin may run the message loop from inside a
        call into it (while it loads, is scanned, opens its window), so a
        command, a timer tick or a closing window can arrive in the middle of
        another. Everything the engine does goes through here: what arrives
        while something is running waits for it to finish. */
    void enqueue (std::function<void()> task);
    void run (const juce::var& message);
    void saveSettledStates();

    std::deque<std::function<void()>> queue;
    bool busy = false;

    /** Set by a plugin whenever something about it changed. */
    struct ChangeFlag final : juce::AudioProcessorListener
    {
        void audioProcessorParameterChanged (juce::AudioProcessor*, int, float) override  { changed = true; ++count; }
        void audioProcessorChanged (juce::AudioProcessor*, const ChangeDetails&) override { changed = true; ++count; }
        void audioProcessorParameterChangeGestureBegin (juce::AudioProcessor*, int) override { ++count; }

        std::atomic<bool> changed { false };

        /** How often it has spoken up: what an editor's view reads to tell
            whether the plugin did something with the pointer just now. */
        std::atomic<juce::uint32> count { 0 };
    };

    /** One node of the graph the server asked for (a board item). */
    struct Slot
    {
        juce::String id, uid, name, status, error;
        Graph::Node::Ptr node;                 // set while loaded
        std::unique_ptr<EditorWindow> window;  // its editor in a window of its own, or
        std::unique_ptr<EditorView> view;      // its editor for showing in the app
        ChangeFlag changes;
        bool settling = false;                 // changed; saved once it stops changing
        juce::int64 savedState = 0;            // hash of the state last sent
        bool instrument = false, hasEditor = false;
        int inputs = 0, outputs = 0;
    };

    struct Scan;

    // Commands.
    juce::var plugins() const;
    void startScan (const juce::var& id);
    void continueScan();
    juce::String pluginFiles() const;
    juce::var pluginFolder() const;
    juce::var listDevices();
    juce::var setDevice (const juce::var& message);
    juce::var setGraph (const juce::var& message);
    juce::var openEditor (const juce::String& id);
    juce::var editorFrame (const juce::var& message);
    juce::var placeEditor (const juce::var& message);
    void parkEditor (const juce::String& id);
    juce::var playNote (const juce::var& message);

    void reply (const juce::var& id, juce::var fields);
    void fail (const juce::var& id, const juce::String& error);

    // Plugins.
    std::unique_ptr<juce::PluginDescription> findPlugin (const juce::String& uid) const;
    void load (Slot&, const juce::String& stateFile);
    void unload (Slot&);
    void rewire (const juce::var& links);
    void connectAudio (Graph::NodeID from, int fromChannels, Graph::NodeID to, int toChannels);
    Slot* slotFor (const juce::String& id);
    juce::var describe (const Slot&) const;
    void sendState (Slot&);
    void closeEditor (const juce::String& id);
    EditorView& viewFor (Slot&);
    void closeIdleViews();
    void savePluginList() const;

    // The device.
    juce::String openDevice();
    void closeDevice();
    juce::var deviceStatus();
    juce::AudioIODeviceType* deviceType();
    void setMidiInputsEnabled (bool);

    void audioDeviceIOCallbackWithContext (const float* const*, int, float* const*, int, int,
                                           const juce::AudioIODeviceCallbackContext&) override;
    void audioDeviceAboutToStart (juce::AudioIODevice*) override;
    void audioDeviceStopped() override;
    void handleIncomingMidiMessage (juce::MidiInput*, const juce::MidiMessage&) override;
    void timerCallback() override;

    Protocol& protocol;
    juce::File folder;

    juce::AudioPluginFormatManager formats;
    juce::AudioPluginFormat* vst3 = nullptr;
    juce::KnownPluginList known;
    juce::String seen;           // the plugin files the last scan looked through
    std::unique_ptr<Scan> scan;

    juce::AudioDeviceManager devices;
    bool devicesStarted = false;
    juce::String wantedOutput;   // empty: the system's default
    juce::String deviceError;
    juce::MidiDeviceListConnection midiDevicesChanged;
    bool midiEnabled = false;

    Graph graph;
    Graph::Node::Ptr outputNode, midiNode;
    juce::MidiMessageCollector midiIn;
    juce::AudioBuffer<float> buffer;
    juce::MidiBuffer midi;
    double sampleRate = 48000.0;
    int blockSize = 512;
    std::atomic<float> peak { 0.0f };   // loudest sample played since last asked

    std::vector<std::unique_ptr<Slot>> slots;
    int statesWritten = 0;
    bool finished = false;

    JUCE_DECLARE_WEAK_REFERENCEABLE (Engine)
    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (Engine)
};

} // namespace refthing
