package dev.rustel.android;

import android.app.Activity;
import android.content.SharedPreferences;
import android.media.MediaPlayer;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.Spinner;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The one-screen Rustel app: pick a provider and paste its key once, edit a
 * score, evaluate it, render it to a WAV file in the app's private storage,
 * play that file, and ask the model to rewrite the score.
 *
 * <p>The provider spinner is the native host's own table
 * ({@link RustelHost#llmPresetsJson}) behind a leading {@code custom} row, so
 * the Java side carries no second copy of the provider list. Picking a
 * provider fills the endpoint and model fields, and both stay editable for
 * any OpenAI-compatible endpoint the table does not name. The key is pasted
 * once: it goes to the preferences and a {@code set} readout, and the field
 * stays empty from then on, so no view draws a stored key again. {@code
 * Clear} removes it.
 *
 * <p>Every native call runs on one background thread, one call at a time:
 * the native handle in {@code crates/android-host/src/jni.rs} borrows the
 * session mutably for each call, so two calls on the same handle must never
 * overlap. {@link #engine} is the single-thread executor that keeps that
 * true; the Evaluate, Ask and Render &amp; Play buttons stay disabled while
 * a call is in flight, so calls never queue behind each other either.
 *
 * <p>The engine thread touches no view. Each button reads what it needs from
 * the views on the UI thread, the job runs on the engine thread, and the
 * completion updates the views back on the UI thread.
 */
public final class MainActivity extends Activity {

    private static final String TAG = "Rustel";

    /**
     * The intent extra that makes the activity run one evaluate + render +
     * play cycle on its own after it starts. The headless-emulator check in
     * {@code android/README.md} launches the activity with it so the whole
     * flow leaves evidence in logcat without a touchscreen.
     */
    private static final String EXTRA_AUTORUN = "dev.rustel.AUTORUN";

    /** The intent extras of the headless LLM check: LLM_AUTORUN makes the
     * activity run one Ask on its own, and the others fill the endpoint,
     * model and prompt fields first, so the whole flow leaves evidence in
     * logcat without a touchscreen (see android/README.md). */
    private static final String EXTRA_LLM_AUTORUN = "dev.rustel.LLM_AUTORUN";
    private static final String EXTRA_LLM_ENDPOINT = "dev.rustel.LLM_ENDPOINT";
    private static final String EXTRA_LLM_MODEL = "dev.rustel.LLM_MODEL";
    private static final String EXTRA_LLM_PROMPT = "dev.rustel.LLM_PROMPT";

    /** The intent extra that picks a provider from the picker at startup,
     * by its preset id, so the headless check can prove the pick fills the
     * endpoint and model fields without a touchscreen (see
     * android/README.md). */
    private static final String EXTRA_LLM_PROVIDER = "dev.rustel.LLM_PROVIDER";

    /** The app's own preferences file for the chosen provider, endpoint,
     * model, key and reference switch. They are stored as plaintext;
     * android/README.md carries the caveat. */
    private static final String LLM_PREFS = "llm";
    /** The preset id the setup started from, {@link #CUSTOM_PROVIDER} when
     * the endpoint and model were typed. */
    private static final String PREF_PROVIDER = "provider";
    private static final String PREF_ENDPOINT = "endpoint";
    private static final String PREF_MODEL = "model";
    private static final String PREF_KEY = "key";
    /** Whether the rewrite carries the full reference rather than the
     * compact one. Absent - the first run - reads as the compact default. */
    private static final String PREF_FULL_REFERENCE = "full_reference";

    /**
     * The picker's first row: no preset, the endpoint and model fields
     * exactly as typed. Selecting it fills nothing, so a setup made before
     * the table existed stays as it was.
     */
    private static final String CUSTOM_PROVIDER = "custom";

    /** How much of the installed score Render &amp; Play renders, in seconds. */
    private static final double RENDER_SECONDS = 8.0;

    /** Every native call runs here, one at a time (see the class doc). */
    private final ExecutorService engine = Executors.newSingleThreadExecutor();

    /** The native session handle, 0 until opened. Only the engine thread
     * touches it: {@link #handle()} opens it, every job runs on it, and
     * the dispose task queued by onDestroy reads it last. */
    private long handle;

    /**
     * The WAV a job wants played once it completes. Set on the engine
     * thread, taken by the completion on the UI thread, hence volatile.
     */
    private volatile File pendingPlayback;

    /**
     * The rewritten score an Ask job wants adopted once it completes. Set
     * on the engine thread, taken by the completion on the UI thread,
     * hence volatile. The completion then evaluates it through the same
     * path the Evaluate button uses.
     */
    private volatile String pendingScore;

    private Spinner providerView;
    private EditText scoreView;
    private EditText endpointView;
    private EditText modelView;
    private EditText keyView;
    private EditText promptView;
    private CheckBox fullReferenceView;
    private TextView noteView;
    private TextView keyStateView;
    private TextView statusView;
    private TextView diagnosticsView;
    private Button evaluateButton;
    private Button askButton;
    private Button renderButton;
    private Button stopButton;
    private Button clearKeyButton;

    /** The key an earlier Ask stored, empty when there is none. It is never
     * put into a view: the key field is for the one paste. */
    private String storedKey = "";

    /** The picker's rows: {@link #CUSTOM_PROVIDER} first, then the host's
     * provider table in its own order. */
    private final List<ProviderPreset> providers = new ArrayList<>();

    /** The id of the picker row the app last showed. A selection change to
     * the same id is the app restoring a saved setup, not the player picking
     * a provider, so it must not overwrite the saved endpoint and model. */
    private String shownProvider = CUSTOM_PROVIDER;

    /** One row of the host's provider table, or the leading custom row. */
    private static final class ProviderPreset {
        final String id;
        final String label;
        final String endpoint;
        final String model;
        final String note;
        final boolean needsKey;

        ProviderPreset(String id, String label, String endpoint, String model,
                       String note, boolean needsKey) {
            this.id = id;
            this.label = label;
            this.endpoint = endpoint;
            this.model = model;
            this.note = note;
            this.needsKey = needsKey;
        }
    }

    /** The custom row: a setup typed by hand needs whatever key it needs. */
    private static final ProviderPreset CUSTOM =
            new ProviderPreset(CUSTOM_PROVIDER, "custom", "", "", "", true);

    /**
     * The picker's listener. A named class rather than an anonymous one:
     * javac writes a {@code MethodParameters} attribute for the unnamed outer
     * instance an inner class's constructor mandates, and the {@code d8} in
     * this build toolchain fails on that entry.
     */
    private static final class ProviderSelection
            implements AdapterView.OnItemSelectedListener {
        private final MainActivity activity;

        ProviderSelection(MainActivity activity) {
            this.activity = activity;
        }

        @Override
        public void onItemSelected(AdapterView<?> parent, View view,
                                   int position, long id) {
            activity.onProviderSelected(position);
        }

        @Override
        public void onNothingSelected(AdapterView<?> parent) {
        }
    }

    /** True while the engine thread runs a call; only touched on the UI
     * thread. */
    private boolean busy;

    private MediaPlayer player;

    /** One unit of work on the engine thread. Returns the diagnostics text
     * to show, and may throw, which the status line reports. */
    private interface EngineJob {
        String run(long handle) throws Exception;
    }

    /**
     * The score the activity opens with. It needs no network: {@code sine}
     * is a synth voice and {@code bd} is the bundled sample.
     */
    private static final String DEFAULT_SCORE =
            "console.log('hello from the score');\n"
            + "$: note(\"c4 e4 g4 c5\").s(\"sine\").gain(0.2)\n"
            + "$: s(\"bd*4\").gain(0.5)\n";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        scoreView = findViewById(R.id.score);
        providerView = findViewById(R.id.llm_provider);
        endpointView = findViewById(R.id.llm_endpoint);
        modelView = findViewById(R.id.llm_model);
        keyView = findViewById(R.id.llm_key);
        promptView = findViewById(R.id.llm_prompt);
        fullReferenceView = findViewById(R.id.llm_full_reference);
        noteView = findViewById(R.id.llm_note);
        keyStateView = findViewById(R.id.llm_key_state);
        statusView = findViewById(R.id.status);
        diagnosticsView = findViewById(R.id.diagnostics);
        evaluateButton = findViewById(R.id.evaluate);
        askButton = findViewById(R.id.ask);
        renderButton = findViewById(R.id.render);
        stopButton = findViewById(R.id.stop);
        clearKeyButton = findViewById(R.id.clear_key);

        scoreView.setText(DEFAULT_SCORE);
        loadLlmConfig();

        evaluateButton.setOnClickListener(v -> evaluate());

        askButton.setOnClickListener(v -> ask());

        clearKeyButton.setOnClickListener(v -> clearKey());

        renderButton.setOnClickListener(v -> renderAndPlay(scoreView.getText()
                .toString(), "render & play"));

        // Rendering is one engine call, so a native stop would queue behind
        // it; stopping the playback is what the button can do immediately.
        stopButton.setOnClickListener(v -> stopPlayback());

        if (getIntent().getBooleanExtra(EXTRA_AUTORUN, false)) {
            renderAndPlay(DEFAULT_SCORE, "autorun");
        }

        String picked = getIntent().getStringExtra(EXTRA_LLM_PROVIDER);
        if (picked != null && !picked.isEmpty()) {
            selectProvider(picked, true);
        }

        if (getIntent().getBooleanExtra(EXTRA_LLM_AUTORUN, false)) {
            llmAutorun();
        }
    }

    /** Evaluate the score in the editor and show its diagnostics; the
     * Ask flow reuses this path once the rewritten score lands. */
    private void evaluate() {
        final String source = scoreView.getText().toString();
        submit("evaluate", h -> {
            RustelHost.evaluate(h, source);
            return RustelHost.diagnosticsJson(h);
        });
    }

    /**
     * Ask the configured model to rewrite the score in the editor. On
     * success the completion adopts the rewritten score and evaluates it
     * through {@link #evaluate()}; on failure the job's throw reports the
     * error text through the diagnostics view, like every other job.
     *
     * <p>A key pasted into the field is taken here, once: it goes to the
     * preferences and the readout, and the field is emptied. With no paste,
     * the key an earlier Ask stored is reused, so a provider needs its key
     * typed once.
     */
    private void ask() {
        final String endpoint = fieldText(endpointView);
        final String model = fieldText(modelView);
        final String pasted = fieldText(keyView);
        if (!pasted.isEmpty()) {
            storeKey(pasted);
        }
        final String key = storedKey;
        final String prompt = fieldText(promptView);
        final String score = scoreView.getText().toString();
        final String provider = selectedProvider().id;
        if (endpoint.isEmpty() || model.isEmpty()) {
            statusView.setText(R.string.ask_failed);
            diagnosticsView.setText(R.string.llm_unconfigured);
            return;
        }
        final int context = fullReferenceView.isChecked()
                ? RustelHost.CONTEXT_FULL : RustelHost.CONTEXT_COMPACT;
        saveLlmConfig(provider, endpoint, model, key, context);
        Log.i(TAG, "ask: asking " + model + " at " + endpoint
                + " with " + (context == RustelHost.CONTEXT_FULL
                        ? "the full reference" : "the compact reference"));
        submit("ask", h -> {
            String rewritten = RustelHost.llmRewrite(h, endpoint, model,
                    key, score, prompt, context);
            pendingScore = rewritten;
            return "the model rewrote the score";
        });
    }

    /** The text of one LLM config or prompt field, trimmed: a pasted URL
     * or model name should not carry its surrounding whitespace into the
     * request. */
    private static String fieldText(EditText view) {
        return view.getText().toString().trim();
    }

    /**
     * Fill the picker and the LLM fields from the app's own preferences; Ask
     * saves them back, so the provider, endpoint, model and key survive
     * restarts.
     */
    private void loadLlmConfig() {
        loadProviders();
        SharedPreferences prefs = getSharedPreferences(LLM_PREFS, MODE_PRIVATE);
        endpointView.setText(prefs.getString(PREF_ENDPOINT, ""));
        modelView.setText(prefs.getString(PREF_MODEL, ""));
        // The stored key stays out of the views: an earlier Ask already put
        // it in the preferences, and only the readout says it is there.
        storedKey = prefs.getString(PREF_KEY, "");
        // Absent on a first run, and absent reads as the compact default:
        // the box is unticked, which is what the studio sends by default.
        fullReferenceView.setChecked(
                prefs.getBoolean(PREF_FULL_REFERENCE, false));
        // The stored id names the preset the setup started from; an id the
        // table no longer has, or none at all, reads as custom. Restoring
        // keeps the saved endpoint and model rather than the preset's.
        selectProvider(prefs.getString(PREF_PROVIDER, CUSTOM_PROVIDER), false);
    }

    private void saveLlmConfig(String provider, String endpoint, String model,
                               String key, int context) {
        getSharedPreferences(LLM_PREFS, MODE_PRIVATE).edit()
                .putString(PREF_PROVIDER, provider)
                .putString(PREF_ENDPOINT, endpoint)
                .putString(PREF_MODEL, model)
                .putString(PREF_KEY, key)
                .putBoolean(PREF_FULL_REFERENCE,
                        context == RustelHost.CONTEXT_FULL)
                .apply();
    }

    /**
     * Fill the picker from the native host's table: {@code custom} first,
     * then one row per preset in the table's own order. Every way the table
     * can fail to arrive - a reply that does not parse, the export's own
     * {@code RuntimeException}, or a library that did not load - leaves the
     * picker offering custom alone, which still works: the endpoint and model
     * fields are typed. This is the first native call of a plain launch, so a
     * failure here must not take the activity down.
     */
    private void loadProviders() {
        List<ProviderPreset> table = new ArrayList<>();
        try {
            JSONArray presets = new JSONArray(RustelHost.llmPresetsJson());
            for (int index = 0; index < presets.length(); index++) {
                JSONObject row = presets.getJSONObject(index);
                table.add(new ProviderPreset(
                        row.getString("id"), row.getString("label"),
                        row.getString("endpoint"), row.getString("model"),
                        row.getString("note"), row.getBoolean("needsKey")));
            }
        } catch (Throwable error) {
            // Throwable like `submit`'s catch: the native side throws
            // RuntimeException, and a library that did not load throws an
            // Error before any of this runs.
            Log.e(TAG, "the provider table is not available", error);
            table.clear();
        }
        providers.add(CUSTOM);
        providers.addAll(table);
        List<String> labels = new ArrayList<>();
        for (ProviderPreset preset : providers) {
            labels.add(preset.label);
        }
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this,
                android.R.layout.simple_spinner_item, labels);
        adapter.setDropDownViewResource(
                android.R.layout.simple_spinner_dropdown_item);
        providerView.setAdapter(adapter);
        providerView.setOnItemSelectedListener(new ProviderSelection(this));
    }

    /** The picker's selection changed: fill the endpoint and model fields
     * when the provider actually changed. Restoring a saved setup selects a
     * row too, so its change lands here as well and keeps the saved
     * endpoint and model. */
    private void onProviderSelected(int position) {
        ProviderPreset preset = providers.get(position);
        showProvider(preset, !preset.id.equals(shownProvider));
    }

    /** The index of the picker row with {@code providerId}, or {@code -1}. */
    private int indexOfProvider(String providerId) {
        for (int index = 0; index < providers.size(); index++) {
            if (providers.get(index).id.equals(providerId)) {
                return index;
            }
        }
        return -1;
    }

    /**
     * Select {@code providerId} in the picker. With {@code fill}, the
     * endpoint and model fields take the preset's values, the way tapping
     * its row does; without, they keep what was saved, which is what
     * restoring a setup needs. An id the table does not have reads as
     * custom.
     */
    private void selectProvider(String providerId, boolean fill) {
        int index = Math.max(0, indexOfProvider(providerId));
        providerView.setSelection(index);
        showProvider(providers.get(index), fill);
    }

    /**
     * Show one picker row: its note, the key readout, and - when a preset is
     * picked - its endpoint and model in the fields. Custom fills nothing,
     * so a hand-typed endpoint stays. The fields stay editable, and they are
     * what Ask sends.
     */
    private void showProvider(ProviderPreset preset, boolean fill) {
        if (fill && !CUSTOM_PROVIDER.equals(preset.id)) {
            endpointView.setText(preset.endpoint);
            modelView.setText(preset.model);
        }
        boolean changed = !preset.id.equals(shownProvider);
        shownProvider = preset.id;
        noteView.setText(preset.note);
        updateKeyState();
        if (changed) {
            Log.i(TAG, "provider: " + preset.id + " endpoint '"
                    + preset.endpoint + "' model '" + preset.model + "'"
                    + (preset.needsKey ? "" : ", no key"));
        }
    }

    /** The picker row that is selected, or custom when there is none. */
    private ProviderPreset selectedProvider() {
        int position = providerView.getSelectedItemPosition();
        if (position < 0 || position >= providers.size()) {
            return CUSTOM;
        }
        return providers.get(position);
    }

    /** Say whether a key is stored, without drawing any part of it. A
     * provider that needs no key says so instead of "not set". */
    private void updateKeyState() {
        int text;
        if (!storedKey.isEmpty()) {
            text = R.string.llm_key_set;
        } else if (!selectedProvider().needsKey) {
            text = R.string.llm_key_not_needed;
        } else {
            text = R.string.llm_key_not_set;
        }
        keyStateView.setText(text);
        clearKeyButton.setEnabled(!storedKey.isEmpty());
    }

    /** Take a key: it goes to the preferences and the readout, and the field
     * is emptied, so no view holds a stored key again. */
    private void storeKey(String key) {
        storedKey = key;
        keyView.setText("");
        getSharedPreferences(LLM_PREFS, MODE_PRIVATE).edit()
                .putString(PREF_KEY, key)
                .apply();
        updateKeyState();
    }

    /** Forget the stored key, leaving the endpoint and model in place. */
    private void clearKey() {
        storeKey("");
        Log.i(TAG, "llm key cleared");
    }

    /** The headless LLM check: fill the endpoint, model and prompt from
     * the intent extras, then run one Ask so the whole flow leaves
     * evidence in logcat and on screen without a touchscreen. */
    private void llmAutorun() {
        String endpoint = getIntent().getStringExtra(EXTRA_LLM_ENDPOINT);
        if (endpoint != null && !endpoint.isEmpty()) {
            endpointView.setText(endpoint);
        }
        String model = getIntent().getStringExtra(EXTRA_LLM_MODEL);
        if (model != null && !model.isEmpty()) {
            modelView.setText(model);
        }
        String prompt = getIntent().getStringExtra(EXTRA_LLM_PROMPT);
        if (prompt != null && !prompt.isEmpty()) {
            promptView.setText(prompt);
        }
        ask();
    }

    /** Evaluate {@code source}, render it and leave the WAV for the
     * completion to play. */
    private void renderAndPlay(String source, String what) {
        submit(what, h -> {
            RustelHost.evaluate(h, source);
            Log.i(TAG, what + ": score evaluated");
            File dir = getFilesDir();
            byte[] wav = RustelHost.renderToWav(
                    h, RENDER_SECONDS, dir.getAbsolutePath());
            File file = new File(dir, RustelHost.RENDER_WAV_NAME);
            if (!file.isFile()) {
                writeWav(file, wav);
            }
            Log.i(TAG, what + ": rendered " + wav.length + " wav bytes to "
                    + file.getAbsolutePath());
            pendingPlayback = file;
            return RustelHost.diagnosticsJson(h);
        });
    }

    /** Open the session on the engine thread, where every other call on the
     * handle runs. */
    private long handle() {
        if (handle == 0) {
            handle = RustelHost.newSession();
            Log.i(TAG, "native session " + handle);
        }
        return handle;
    }

    /**
     * Run one job on the engine thread and show what it answered. While a
     * job runs the Evaluate, Ask and Render &amp; Play buttons are disabled,
     * so jobs never queue behind each other and the handle sees one call
     * at a time.
     */
    private void submit(String what, EngineJob job) {
        if (busy) {
            return;
        }
        busy = true;
        setButtonsEnabled(false);
        statusView.setText(what + "...");
        engine.execute(() -> {
            String diagnostics;
            boolean ok;
            try {
                diagnostics = job.run(handle());
                ok = true;
            } catch (Throwable error) {
                Log.e(TAG, what + " failed", error);
                diagnostics = error.getMessage();
                ok = false;
            }
            final String text = diagnostics == null
                    ? what + " failed with no message" : diagnostics;
            final boolean done = ok;
            runOnUiThread(() -> {
                busy = false;
                setButtonsEnabled(true);
                statusView.setText(done ? what + " done" : what + " failed");
                diagnosticsView.setText(text);
                File playback = pendingPlayback;
                pendingPlayback = null;
                if (done && playback != null) {
                    play(playback);
                }
                String rewritten = pendingScore;
                pendingScore = null;
                if (done && rewritten != null) {
                    scoreView.setText(rewritten);
                    Log.i(TAG, "ask: adopted the rewritten score ("
                            + rewritten.length() + " chars)");
                    evaluate();
                }
            });
        });
    }

    private void setButtonsEnabled(boolean enabled) {
        evaluateButton.setEnabled(enabled);
        askButton.setEnabled(enabled);
        renderButton.setEnabled(enabled);
    }

    private void play(File wav) {
        releasePlayer();
        MediaPlayer fresh = new MediaPlayer();
        try {
            fresh.setDataSource(wav.getAbsolutePath());
            fresh.prepare();
            fresh.start();
            player = fresh;
        } catch (IOException error) {
            Log.e(TAG, "playback of " + wav + " failed", error);
            fresh.release();
        }
    }

    /** Stop and forget the current playback, if any. */
    private void releasePlayer() {
        if (player != null) {
            player.stop();
            player.release();
            player = null;
        }
    }

    private void stopPlayback() {
        if (player != null) {
            releasePlayer();
            statusView.setText(R.string.status_idle);
        }
    }

    /**
     * The render writes the WAV itself when it gets an output directory;
     * this is the fallback if the file is missing anyway.
     */
    private static void writeWav(File file, byte[] wav) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(wav);
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        stopPlayback();
        // Queued behind any call still running, so the handle stays
        // single-threaded to the end. The read runs inside the queued task
        // because a first job still in flight has not set the handle yet;
        // read on the UI thread it could miss the session that job is about
        // to open, and that session would leak. shutdown() lets the queued
        // work finish.
        engine.execute(() -> {
            long live = handle;
            if (live != 0) {
                RustelHost.dispose(live);
            }
        });
        engine.shutdown();
    }
}
