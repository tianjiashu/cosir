// 发布平台只有 macOS、Linux、Windows：进程归属、沙箱与退出观察都只为这三者实现，别的平台没有可用的
// 清理与隔离，不能悄悄编译出一个「看似能跑、实则不清理」的 worker。
#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
compile_error!("terminal worker supports only macOS, Linux and Windows");

mod exec;
mod process;
mod protocol;
mod sandbox;
mod session;
mod worker;

fn main() {
    let result = run();
    if let Err(error) = result {
        eprintln!("terminal worker failed: {error:#}");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--probe-sandbox") {
        std::process::exit(sandbox::probe().report());
    }
    let mut args = std::env::args_os().skip(1);
    let mut stdio = false;
    let mut instance_id = None;
    while let Some(argument) = args.next() {
        match argument.to_string_lossy().as_ref() {
            "--stdio" => stdio = true,
            "--instance-id" => {
                instance_id = args
                    .next()
                    .map(|value| value.to_string_lossy().into_owned());
            }
            _ => anyhow::bail!("unknown terminal worker argument"),
        }
    }
    if !stdio {
        anyhow::bail!("terminal worker requires --stdio")
    }
    let instance_id = instance_id.ok_or_else(|| anyhow::anyhow!("missing --instance-id"))?;
    worker::run(instance_id)
}
