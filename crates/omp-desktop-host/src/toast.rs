//! Windows toast notifications (WinRT) on a dedicated MTA thread.
//!
//! Toasts use protocol activation (`activationType="protocol"`): a click — on the popup or later
//! in Notification Center — launches `omp-desktop-host --activate <uri>` via the HKCU protocol
//! handler, which forwards to the running host (see `activation.rs`). This works for an
//! unpackaged app without a COM activator and even after the toast's creator exited.

use std::sync::mpsc;

use crate::integration::AUMID;

#[derive(Debug, Clone)]
pub struct ToastRequest {
    pub title: String,
    pub body: String,
    /// Protocol URI opened on click.
    pub launch: String,
    /// Replaces an earlier toast with the same tag+group (one per session and category).
    pub tag: String,
    pub group: String,
}

#[derive(Clone)]
pub struct Toaster {
    tx: mpsc::Sender<ToastRequest>,
}

impl Toaster {
    pub fn start() -> Toaster {
        let (tx, rx) = mpsc::channel::<ToastRequest>();
        let spawned = std::thread::Builder::new()
            .name("toasts".into())
            .spawn(move || toast_thread(rx));
        if let Err(err) = spawned {
            tracing::error!(%err, "cannot start toast thread");
        }
        Toaster { tx }
    }

    pub fn show(&self, req: ToastRequest) {
        let _ = self.tx.send(req);
    }
}

fn toast_thread(rx: mpsc::Receiver<ToastRequest>) {
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
    // SAFETY: initializes WinRT for this dedicated thread only.
    if let Err(err) = unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        tracing::error!(%err, "RoInitialize failed; toasts disabled");
        return;
    }
    while let Ok(req) = rx.recv() {
        match show(&req) {
            Ok(()) => tracing::info!(group = %req.group, "toast shown"),
            Err(err) => tracing::warn!(%err, "toast failed"),
        }
    }
}

fn show(req: &ToastRequest) -> windows::core::Result<()> {
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{
        NotificationSetting, ToastNotification, ToastNotificationManager,
    };
    use windows::core::HSTRING;

    let xml = toast_xml(req);
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(xml))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    toast.SetTag(&HSTRING::from(truncate(&req.tag, 64)))?;
    toast.SetGroup(&HSTRING::from(truncate(&req.group, 64)))?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))?;
    if let Ok(setting) = notifier.Setting()
        && setting != NotificationSetting::Enabled
    {
        tracing::warn!(
            ?setting,
            "toasts are disabled for OMP Desktop in Windows settings"
        );
    }
    notifier.Show(&toast)
}

fn toast_xml(req: &ToastRequest) -> String {
    format!(
        "<toast activationType=\"protocol\" launch=\"{}\"><visual><binding template=\"ToastGeneric\">\
         <text hint-maxLines=\"1\">{}</text><text>{}</text></binding></visual></toast>",
        xml_escape(&req.launch),
        xml_escape(&req.title),
        xml_escape(&req.body)
    )
}

fn truncate(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // XML 1.0 forbids most C0 controls.
            c if (c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r') => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_is_escaped() {
        let req = ToastRequest {
            title: "a<b>&\"c\"".into(),
            body: "line\u{1}".into(),
            launch: "omp-desktop-host:open?instanceId=x&hostFile=y".into(),
            tag: "t".into(),
            group: "g".into(),
        };
        let xml = toast_xml(&req);
        assert!(xml.contains("launch=\"omp-desktop-host:open?instanceId=x&amp;hostFile=y\""));
        assert!(xml.contains("a&lt;b&gt;&amp;&quot;c&quot;"));
        assert!(xml.contains("<text>line </text>"));
    }
}
