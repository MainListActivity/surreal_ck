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

#[test]
fn motion_frames() -> Result<(), String> {
    use nsh_core::{MountItem, TransformKind};
    use std::{
        sync::{Arc, Mutex},
        time::{Duration, SystemTime},
    };
    #[derive(Default)]
    struct Frames {
        entrance: Vec<(f32, f32)>,
        angles: Vec<f32>,
        scales: Vec<f32>,
        heights: Vec<f32>,
        images: Vec<nsh_core::NodeId>,
    }
    let mut config = EngineConfig::new(Root::of::<jiji_preview::App>());
    config.environment.os = nsh_core::platform::Os::MacOs;
    config.environment.idiom = nsh_core::platform::Idiom::Desktop;
    config.clock = nsh_engine::Clock::manual(SystemTime::UNIX_EPOCH).with_frames();
    let mut a = Headless::start(config).unwrap();
    a.set_viewport(Size::new(px(1366.), px(900.)))?;
    a.wait_for("产品设计组")?;
    let ms = Duration::from_millis;
    a.run_for(ms(300))?;
    let frames = Arc::new(Mutex::new(Frames::default()));
    let output = frames.clone();
    a.observe(move |_, batch| {
        let mut f = output.lock().unwrap();
        for item in &batch.items {
            match item {
                MountItem::ViewStyle { style, .. } => {
                    for op in style.transform.ops() {
                        match op.kind {
                            TransformKind::TranslateY => f.entrance.push((style.opacity, op.value)),
                            TransformKind::Rotate => f.angles.push(op.value),
                            TransformKind::Scale => f.scales.push(op.value),
                            _ => {}
                        }
                    }
                }
                MountItem::Frame { frame, .. } => f.heights.push(frame.size.height.0),
                MountItem::Image { id, .. } => f.images.push(*id),
                _ => {}
            }
        }
    });
    a.hover("id:brand-cat >> nth=0")?;
    a.run_for(ms(300))?;
    a.press("点赞")?;
    a.run_for(ms(350))?;
    a.press("切换输入框大小")?;
    a.run_for(ms(300))?;
    {
        let f = frames.lock().unwrap();
        assert!(f.scales.iter().any(|s| *s > 1.35), "{:?}", f.scales);
        assert!(
            f.heights.iter().any(|v| (*v - 315.).abs() < 1.),
            "{:?}",
            f.heights
        );
        assert!(
            f.angles.iter().any(|v| (*v + 10.).abs() < 0.01),
            "{:?}",
            f.angles
        );
    }
    a.press("设置")?;
    a.run_for(ms(220))?;
    {
        let mut f = frames.lock().unwrap();
        assert_eq!(f.entrance.first(), Some(&(0., 6.)));
        assert_eq!(f.entrance.last(), Some(&(1., 0.)));
        assert!(f.entrance.len() > 4);
        assert!(
            f.entrance
                .windows(2)
                .all(|v| v[0].0 <= v[1].0 && v[0].1 >= v[1].1)
        );
        f.images.clear();
    }
    a.fast_forward(ms(4000))?;
    a.run_for(ms(650))?;
    {
        let mut f = frames.lock().unwrap();
        assert!(
            f.images
                .iter()
                .any(|id| f.images.iter().filter(|other| *other == id).count() == 6),
            "{:?}",
            f.images
        );
        f.images.clear();
    }
    a.set_environment("reduce motion", |env| env.reduce_motion = true)?;
    a.fast_forward(ms(5500))?;
    a.run_for(ms(600))?;
    assert!(frames.lock().unwrap().images.is_empty());
    Ok(())
}

#[test]
fn desktop_breakpoints() -> Result<(), String> {
    let mut config = EngineConfig::new(Root::of::<jiji_preview::App>());
    config.environment.os = nsh_core::platform::Os::MacOs;
    config.environment.idiom = nsh_core::platform::Idiom::Desktop;
    let mut a = Headless::start(config).unwrap();
    for (width, height) in [
        (1600., 1000.),
        (1366., 900.),
        (1152., 800.),
        (821., 740.),
        (820., 740.),
        (390., 844.),
        (1366., 900.),
    ] {
        a.set_viewport(Size::new(px(width), px(height)))?;
        a.wait_for("产品设计组")?;
        if width > 820. {
            a.wait_for("群公告")?;
            assert!(a.screen().matches("id:draft")?);
        } else {
            assert!(!a.screen().matches("id:draft")?);
        }
    }
    Ok(())
}
