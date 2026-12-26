use nsh_core::prelude::{Size, px};
use nsh_engine::{EngineConfig, Root};
use nsh_testing::Headless;
fn app(width: f32) -> Result<Headless, String> {
    let mut a = Headless::start(EngineConfig::new(Root::of::<jiji_preview::App>())).unwrap();
    a.set_viewport(Size::new(px(width), px(900.)))?;
    a.wait_for("产品设计组")?;
    Ok(a)
}
#[test]
fn meeting() -> Result<(), String> {
    let mut a = app(1366.)?;
    a.press("会议")?;
    a.press("发起会议")?;
    a.wait_for("会前检查")?;
    a.press("麦克风")?;
    a.press("进入预览")?;
    a.wait_for("会议预览")?;
    a.press("离开")?;
    a.press("文件")?;
    a.wait_for("吉吉协作主视觉.webp")
}
#[test]
fn mobile() -> Result<(), String> {
    let mut a = app(390.)?;
    a.press("产品设计组")?;
    a.wait_for("群公告")?;
    a.press("返回")?;
    a.press("通讯录")?;
    a.press("陈宇")?;
    a.press("发消息")?;
    a.wait_for("需求文档我更新好了")
}
#[test]
fn composer() -> Result<(), String> {
    let mut a = app(1366.)?;
    a.press("问问吉吉")?;
    a.press("提取评审待办")?;
    a.press("插入输入框")?;
    a.press("发送")?;
    a.press("添加附件")?;
    a.press("id:panel >> 吉吉协作主视觉.webp")?;
    a.wait_for("移除附件")?;
    a.press("移除附件")?;
    a.press("会话详情")?;
    a.press("消息免打扰")?;
    a.press("会话文件")?;
    a.wait_for("吉吉协作主视觉.webp")
}
#[test]
fn draft_is_scoped_to_the_selected_chat() -> Result<(), String> {
    let mut a = app(1366.)?;
    a.type_text("id:draft", "先保存草稿")?;
    a.press("吉吉全员群")?;
    assert_eq!(a.screen().input_text("id:draft")?, Some(""));
    a.press("产品设计组")?;
    assert_eq!(a.screen().input_text("id:draft")?, Some("先保存草稿"));
    a.press("发送")?;
    a.wait_for("先保存草稿")?;
    assert_eq!(a.screen().input_text("id:draft")?, Some(""));
    a.press("未读")?;
    assert!(!a.shows("吉吉全员群"));
    a.press("全部")?;
    a.wait_for("吉吉全员群")
}
#[test]
fn settings_and_reactions() -> Result<(), String> {
    let mut a = app(1366.)?;
    a.press("点赞")?;
    a.wait_for("4")?;
    a.press("设置")?;
    a.press("紧凑会话列表")?;
    a.press("关于吉吉协作")?;
    a.press("开发者诊断")?;
    a.wait_for("本地交互预览 · 未连接原生传输服务")?;
    a.press("关闭")?;
    a.press("群公告")?;
    a.press("发起设计评审会议")?;
    a.wait_for("新版设计评审")
}
