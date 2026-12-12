"""OBS 脚本。复用同一进程内已经登录的 B 站脚本，不读取凭据。"""

import sys
import time

import obspython as obs


_last_start = -float("inf")


def script_description():
    return "PureYTB 一键开播。请在 bilibili_live_multi.py 之后加载，无需绑定键盘快捷键。"


def _bilibili():
    bili = sys.modules.get("bilibili_live_multi")
    if not bili or not getattr(bili, "__script_data__", None):
        raise RuntimeError("请先加载 bilibili_live_multi.py")
    if not bili.GlobalVariableOfData.networkConnectionStatus:
        raise RuntimeError("B 站脚本网络未就绪，请重载脚本")
    platform = bili.widget.ComboBox.liveStreamingPlatform
    selected = obs.obs_data_get_string(bili.GlobalVariableOfData.script_settings, platform.Name)
    if selected not in platform.Dictionary.values():
        raise RuntimeError("请检查 B 站登录和开播平台")
    area = str(bili.widget.ComboBox.roomSubArea.Value)
    if not area.isdigit() or int(area) <= 0:
        raise RuntimeError("请检查 B 站直播分区")
    return bili


def _start(pressed):
    global _last_start
    if not pressed or obs.obs_frontend_streaming_active() or time.monotonic() - _last_start < 30:
        return
    try:
        bili = _bilibili()
        bili.clear_cache()
        if bili.get_live_status() != 0:
            obs.script_log(obs.LOG_WARNING, "B 站已开播或无法确认房间状态，跳过申请。")
            return
        scene = obs.obs_frontend_get_current_scene()
        if not scene:
            return
        try:
            if obs.obs_source_get_name(scene) != "转播" or obs.obs_frontend_streaming_active():
                return
        finally:
            obs.obs_source_release(scene)

        _last_start = time.monotonic()
        # 原脚本启动时从 commonData 读取开关，可能与 OBS 面板里保存的值不同。
        # 仅此次明确请求开播时联动推流，不改变用户的手动开播、停播偏好。
        checks = bili.widget.CheckBox
        original = checks.autoFillStreamServer.Bool, checks.linkStreamLiveStart.Bool
        # 按钮末尾会刷新脚本属性面板。面板未打开时，其 Qt 控件可能已释放。
        refresh = bili.update_ui_interface_data
        try:
            checks.autoFillStreamServer.Bool = checks.linkStreamLiveStart.Bool = True
            bili.update_ui_interface_data = lambda: True
            bili.ButtonFunction.button_function_start_live()
        finally:
            bili.update_ui_interface_data = refresh
            checks.autoFillStreamServer.Bool, checks.linkStreamLiveStart.Bool = original
    except Exception as exc:
        # 请求异常可能包含账号数据，只记录异常类型。
        obs.script_log(obs.LOG_ERROR, "B 站开播失败，请检查脚本状态（%s）" % type(exc).__name__)


def script_load(settings):
    try:
        _bilibili()
    except RuntimeError as exc:
        obs.script_log(obs.LOG_WARNING, str(exc))
        return
    obs.obs_hotkey_register_frontend("pureytb.bilibili.start", "PureYTB 开始 B 站直播并推流", _start)
