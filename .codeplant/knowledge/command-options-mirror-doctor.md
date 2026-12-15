# Convention proposal: command runners use the runDoctor option names

A `run<Command>()` function that takes injectable dependencies uses the same option names as `runDoctor` in src/doctor.ts:

- `forge`: a function `(project, secrets) => Promise<Forge>` that opens the forge of a project.
- `secrets`: a function `(config) => SecretProvider`.

Holdout tests follow the existing runners. In codeplant #17, `runSetup` used `forge` for the forge kind and `openForge` for the function. The holdout tests passed a function in `forge`, and seven criteria failed.
