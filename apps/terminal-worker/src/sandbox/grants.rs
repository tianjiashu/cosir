use serde::Deserialize;
use std::path::PathBuf;

/// 用户在系统级配置里长期放行的本机通信目标：沙箱仍在，只多开这几条口子。
///
/// 后端已按平台裁掉落实不了的项、校验过名字与路径，这里只守进程边界上的两件事：
/// 平台确实能落实（不能落实就拒绝启动，不静默当作已放行），socket 路径是绝对路径。
/// socket 路径不要求存在（服务没起时文件不在，不能因此让所有命令都启动失败），也不参与
/// `ExecutionPolicy::validate` 的规范化比对。
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SandboxGrants {
    /// Mach 服务全名，或以 `*` 结尾的前缀（`com.citrolabs.*`）。
    pub mach_services: Vec<String>,
    pub unix_sockets: Vec<PathBuf>,
    /// 本机回环上的监听与连接；外网仍按 `network`。
    pub localhost: bool,
    /// 向其他 App 发 Apple Events 与经 LaunchServices 打开 App：被驱动的 App 不在沙箱里。
    pub apple_events: bool,
}

impl SandboxGrants {
    pub fn is_empty(&self) -> bool {
        self.mach_services.is_empty()
            && self.unix_sockets.is_empty()
            && !self.localhost
            && !self.apple_events
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            super::GRANTS_ENFORCEABLE || self.is_empty(),
            "sandbox grants are only enforceable on macOS"
        );
        for path in &self.unix_sockets {
            anyhow::ensure!(
                path.is_absolute(),
                "sandbox grant socket path must be absolute: {}",
                path.display()
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::SandboxGrants;

    #[test]
    fn rejects_relative_socket_paths() {
        let grants = SandboxGrants {
            unix_sockets: vec!["relative.sock".into()],
            ..Default::default()
        };
        assert!(grants.validate().is_err());
    }

    /// 平台落实不了放行时拒绝，不静默当作已放行；落实得了时照常接受。
    #[test]
    fn refuses_grants_it_cannot_enforce() {
        let grants = SandboxGrants {
            localhost: true,
            ..Default::default()
        };
        assert_eq!(grants.validate().is_ok(), super::super::GRANTS_ENFORCEABLE);
    }
}
