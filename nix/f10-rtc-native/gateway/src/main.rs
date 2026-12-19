use std::process::ExitCode;

use f10_gateway::cli::{self, Command};
use f10_gateway::run::link::PROTOCOL;
use f10_gateway::service::{self, Action};

fn main() -> ExitCode {
    let command = match cli::parse(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("f10-gateway: {error}\n\n{}", cli::USAGE);
            return ExitCode::from(2);
        }
    };
    match command {
        Command::Version => {
            println!(
                "f10-gateway {}{} (link protocol {}-{})",
                env!("CARGO_PKG_VERSION"),
                if cfg!(feature = "dev") { "+dev" } else { "" },
                PROTOCOL[0],
                PROTOCOL[1]
            );
            ExitCode::SUCCESS
        }
        Command::Help => {
            println!("{}", cli::USAGE);
            ExitCode::SUCCESS
        }
        Command::ServiceInstall { state, command } => {
            service_command(Action::Install, state, &command)
        }
        Command::ServiceUninstall { state } => service_command(Action::Uninstall, state, &[]),
        Command::ServiceRestart { state } => service_command(Action::Restart, state, &[]),
        Command::ServiceStatus { state } => service_command(Action::Status, state, &[]),
        Command::Run(args) => f10_gateway::run::run(args),
        // `pair --json` / `status --json` print `cli::json::{PairJson, StatusJson}` once the admin
        // socket lands (S6); until then every admin command says so, and Node's host CLI shows it.
        _ => {
            eprintln!("f10-gateway: not implemented yet");
            ExitCode::FAILURE
        }
    }
}

fn service_command(
    action: Action,
    state: Option<std::path::PathBuf>,
    command: &[std::ffi::OsString],
) -> ExitCode {
    match service::run(action, state, command) {
        Ok(output) => {
            print!("{output}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("f10-gateway: {error}");
            ExitCode::FAILURE
        }
    }
}
