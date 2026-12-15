# Convention proposal: `path` in a command runner is the PATH

This adds to `command-options-mirror-doctor.md`.

In `runDoctor`, the `path` option is the PATH for the command lookup. Other `run<Command>()` functions use `path` for the same meaning.

Give a file system path of the user another name, for example `localPath` for the `--path` option of `codeplant setup`.

In codeplant #17, `runSetup` used `path` for the local path of the clone. The holdout tests passed a PATH directory in `path`, and seven criteria failed.
