use std::process::ExitCode;

use f10_gateway::cli::{self, Command};
use f10_gateway::run::link::PROTOCOL;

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
        _ => {
            eprintln!("f10-gateway: not implemented yet");
            ExitCode::FAILURE
        }
    }
}
