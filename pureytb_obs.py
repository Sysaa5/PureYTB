"""OBS 脚本。复用同一进程内已经登录的 B 站脚本，不读取凭据。"""

import json
import sys
import time
from pathlib import Path

import obspython as obs


_last_start = -float("inf")
_start_file = Path(__file__).with_name(".ytl-start.json")
_stop_file = Path(__file__).with_name(".ytl-stop.json")
_resize_file = Path(__file__).with_name(".ytl-resize.json")
_resize_guard = None


def script_description():
    return "PureYTB 一键开播、切换分辨率和关播。请在 bilibili_live_multi.py 之后加载，无需绑定键盘快捷键。"


def _bilibili(require_area=True):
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
    if require_area and (not area.isdigit() or int(area) <= 0):
        raise RuntimeError("请检查 B 站直播分区")
    return bili


def _in_scene(expected):
    scene = obs.obs_frontend_get_current_scene()
    if not scene:
        return False
    try:
        return bool(expected) and obs.obs_source_get_name(scene) == expected
    finally:
        obs.obs_source_release(scene)


def _click(bili, button):
    # 按钮末尾会刷新脚本属性面板。面板未打开时，其 Qt 控件可能已释放。
    refresh = bili.update_ui_interface_data
    try:
        bili.update_ui_interface_data = lambda: True
        return button()
    finally:
        bili.update_ui_interface_data = refresh


def _read_request(file):
    try:
        request = json.loads(file.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return None
    return request if isinstance(request, dict) else None


def _reply(file, request, result):
    tmp = file.with_suffix(".tmp")
    try:
        tmp.write_text(json.dumps({**request, "result": result}), encoding="utf-8")
        # 写回前再核对，避免覆盖已取消或被替换的请求。
        if _read_request(file) == request:
            tmp.replace(file)
            return True
    except OSError as exc:
        obs.script_log(obs.LOG_ERROR, "写入请求回执失败（%s）" % type(exc).__name__)
    try:
        tmp.unlink(missing_ok=True)
    except OSError:
        pass
    return False


def _start(pressed):
    global _last_start
    if not pressed or obs.obs_frontend_streaming_active() or time.monotonic() - _last_start < 30:
        return
    try:
        if not _start_file.exists():
            return
        request = json.loads(_start_file.read_text(encoding="utf-8"))
        if request["expires"] < time.time() or not _in_scene(request["sceneName"]):
            return
        bili = _bilibili()
        bili.clear_cache()
        if bili.get_live_status() != 0:
            obs.script_log(obs.LOG_WARNING, "B 站已开播或无法确认房间状态，跳过申请。")
            return
        if (obs.obs_frontend_streaming_active() or not _in_scene(request["sceneName"])
                or not _start_file.exists() or request["expires"] < time.time()
                or json.loads(_start_file.read_text(encoding="utf-8")) != request):
            return

        _last_start = time.monotonic()
        # 原脚本启动时从 commonData 读取开关，可能与 OBS 面板里保存的值不同。
        # 仅此次明确请求开播时联动推流，不改变用户的手动开播、停播偏好。
        checks = bili.widget.CheckBox
        original = checks.autoFillStreamServer.Bool, checks.linkStreamLiveStart.Bool
        try:
            checks.autoFillStreamServer.Bool = checks.linkStreamLiveStart.Bool = True
            _click(bili, bili.ButtonFunction.button_function_start_live)
        finally:
            checks.autoFillStreamServer.Bool, checks.linkStreamLiveStart.Bool = original
    except Exception as exc:
        # 请求异常可能包含账号数据，只记录异常类型。
        obs.script_log(obs.LOG_ERROR, "B 站开播失败，请检查脚本状态（%s）" % type(exc).__name__)


def _stop_room(scene_name):
    # OBS 停推事件可能已触发原脚本的联动下播，必须跳过缓存再判断。
    bili = _bilibili(require_area=False)
    bili.clear_cache()
    status = bili.get_live_status()
    if status == 0:
        return "offline"
    if status != 1:
        return "unknown"
    if obs.obs_frontend_streaming_active() or not _in_scene(scene_name):
        return "changed"
    _click(bili, bili.ButtonFunction.button_function_stop_live)
    # 只重查状态，不重复发关播请求。按钮返回成功也可能有状态同步延迟。
    for attempt in range(4):
        if attempt:
            time.sleep(1)
        bili.clear_cache()
        if bili.get_live_status() == 0:
            return "stopped"
    return "unconfirmed"


def _stop(pressed):
    global _last_start
    if not pressed or not _stop_file.exists():
        return
    # WebSocket 的热键响应只代表已触发。给本次命令返回独立的房间状态回执。
    request = json.loads(_stop_file.read_text(encoding="utf-8"))
    if request.get("result") or request["expires"] < time.time():
        return
    try:
        result = _stop_room(request["sceneName"])
    except Exception as exc:
        obs.script_log(obs.LOG_ERROR, "B 站关播状态未确认（%s）" % type(exc).__name__)
        result = "unknown"
    if result in ("stopped", "offline"):
        _last_start = -float("inf")
    _reply(_stop_file, request, result)


def _restore_resize():
    global _resize_guard
    if _resize_guard is None:
        return
    _, checks, original = _resize_guard
    _resize_guard = None
    checks.linkStreamLiveStop.Bool, checks.linkStreamLiveStart.Bool = original
    obs.timer_remove(_watch_resize)


def _watch_resize():
    if _resize_guard is None:
        return
    reply = _resize_guard[0]
    if time.time() < reply["expires"]:
        try:
            if _read_request(_resize_file) == reply:
                return
        except OSError:
            # 临时读锁期间仍可能处于停推流程，保留保护直至能读取或请求过期。
            return
    _restore_resize()


def _resize_status(request):
    expires = request.get("expires")
    if (not isinstance(request.get("id"), str) or not request["id"].strip()
            or not isinstance(request.get("sceneName"), str) or not request["sceneName"]
            or not isinstance(expires, (int, float)) or not time.time() < expires < float("inf")):
        return "invalid"
    if not _in_scene(request["sceneName"]) or not obs.obs_frontend_streaming_active():
        return "changed"
    return "ready"


def _prepare_resize(request):
    global _resize_guard
    status = _resize_status(request)
    if status != "ready":
        return status
    # 仅屏蔽原脚本对 STREAMING_STOPPED / STARTED 两个事件的联动，不写入用户设置。
    checks = _bilibili(require_area=False).widget.CheckBox
    original = checks.linkStreamLiveStop.Bool, checks.linkStreamLiveStart.Bool
    _resize_guard = {**request, "result": "ready"}, checks, original
    checks.linkStreamLiveStop.Bool = checks.linkStreamLiveStart.Bool = False
    obs.timer_add(_watch_resize, 250)
    return _resize_status(request)


def _resize(pressed):
    if not pressed:
        return
    # 连续换源时，上一条请求的清理定时器可能还没执行。
    _watch_resize()
    if _resize_guard is not None:
        return
    ready = False
    try:
        request = _read_request(_resize_file)
        if request is None or "result" in request:
            return
        try:
            result = _prepare_resize(request)
        except Exception as exc:
            obs.script_log(obs.LOG_ERROR, "未能暂停 B 站推流联动（%s）" % type(exc).__name__)
            result = "unavailable"
        ready = _reply(_resize_file, request, result) and result == "ready"
    except OSError as exc:
        obs.script_log(obs.LOG_ERROR, "读取切换分辨率请求失败（%s）" % type(exc).__name__)
    finally:
        if not ready:
            _restore_resize()


def script_unload():
    if _resize_guard is not None:
        try:
            _reply(_resize_file, _resize_guard[0], "unavailable")
        finally:
            _restore_resize()


def script_load(settings):
    try:
        _bilibili(require_area=False)
        obs.obs_hotkey_register_frontend("pureytb.bilibili.stop.v2", "PureYTB 确认并结束 B 站直播", _stop)
        obs.obs_hotkey_register_frontend("pureytb.bilibili.resize.v2", "PureYTB 切换分辨率时暂停 B 站联动", _resize)
        _bilibili()
    except RuntimeError as exc:
        obs.script_log(obs.LOG_WARNING, str(exc))
        return
    obs.obs_hotkey_register_frontend("pureytb.bilibili.start.v2", "PureYTB 开始 B 站直播并推流", _start)
