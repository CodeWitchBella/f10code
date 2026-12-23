#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::process::ExitCode;

use f10_gateway::cli::{self, Command};
use f10_gateway::run::link::PROTOCOL;
use f10_gateway::run::output::complain;
use f10_gateway::service::{self, Action};
use f10_gateway::update;

fn main() -> ExitCode {
    let command = match cli::parse(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(error) => {
            complain(&format!("f10-gateway: {error}\n\n{}\n", cli::USAGE));
            return ExitCode::from(2);
        }
    };
    match command {
        Command::Version => {
            println!(
                "f10-gateway {}{}{} (link protocol {}-{})",
                update::installed_version(),
                if cfg!(feature = "dev") { "+dev" } else { "" },
                if cfg!(feature = "test-trust") {
                    "+test-trust"
                } else {
                    ""
                },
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
        Command::SelfCheck { state } => match update::self_check(&state) {
            Ok(answer) => {
                println!("{answer}");
                ExitCode::SUCCESS
            }
            Err(error) => {
                complain(&format!("{error}\n"));
                ExitCode::FAILURE
            }
        },
        Command::Run(args) => f10_gateway::run::run(args),
        // pair, devices, revoke, config, status: over the admin socket.
        admin => cli::admin::run(&admin).unwrap_or(ExitCode::from(2)),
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
            complain(&format!("f10-gateway: {error}\n"));
            ExitCode::FAILURE
        }
    }
}
