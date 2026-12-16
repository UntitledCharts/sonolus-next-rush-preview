use sonolus_next_rush_preview::Runtime;
use std::io::{self, Write};
use std::{env, fs, process::ExitCode};

fn run() -> Result<(), String> {
    let args: Vec<_> = env::args().skip(1).collect();
    if !(3..=6).contains(&args.len()) {
        return Err(
            "Usage: preview-frame WATCH LEVEL SECONDS [CONFIGURATION [ROM [OPTIONS_JSON]]]".into(),
        );
    }
    let read = |index| match args.get(index) {
        Some(path) => fs::read(path).map_err(|e| format!("{path}: {e}")),
        None => Ok(Vec::new()),
    };
    let seconds = args[2]
        .parse::<f32>()
        .ok()
        .filter(|x| x.is_finite())
        .ok_or("Expected finite seconds")?;
    let mut runtime = Runtime::new(&read(0)?, &read(1)?, &read(3)?, &read(4)?, &read(5)?)?;
    let mut bytes = Vec::new();
    runtime.frame(seconds, true)?.encode(&mut bytes);
    io::stdout()
        .lock()
        .write_all(&bytes)
        .map_err(|e| e.to_string())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
