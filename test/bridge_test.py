"""在模拟 OBS 和 B 站接口上测试，绝不连接真实直播间。"""

import importlib.util
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch


class BridgeTest(unittest.TestCase):
    def setUp(self):
        self.obs = Mock()
        self.obs.obs_data_get_string.return_value = "pc_link"
        self.obs.obs_frontend_streaming_active.return_value = False
        self.obs.obs_source_get_name.return_value = "转播"
        self.checks = NS(autoFillStreamServer=NS(Bool=False), linkStreamLiveStart=NS(Bool=False))
        self.refresh = Mock()
        self.bili = NS(
            __script_data__=object(),
            GlobalVariableOfData=NS(networkConnectionStatus=True, script_settings={}),
            widget=NS(
                ComboBox=NS(
                    liveStreamingPlatform=NS(Name="platform", Dictionary={"直播姬（pc）": "pc_link"}),
                    roomSubArea=NS(Value="744"),
                ),
                CheckBox=self.checks,
            ),
            clear_cache=Mock(), get_live_status=Mock(return_value=0),
            update_ui_interface_data=self.refresh, ButtonFunction=Mock(),
        )
        modules = patch.dict(sys.modules, {"obspython": self.obs, "bilibili_live_multi": self.bili})
        modules.start()
        self.addCleanup(modules.stop)
        spec = importlib.util.spec_from_file_location("bridge", Path(__file__).parents[1] / "pureytb_obs.py")
        self.bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.bridge)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.bridge._stop_file = Path(tmp.name) / "stop.json"
        self.bridge._start_file = Path(tmp.name) / "start.json"
        self.start_request("转播")

    def start_request(self, name):
        request = {"id": "test", "expires": time.time() + 30, "sceneName": name}
        self.bridge._start_file.write_text(json.dumps(request), encoding="utf-8")

    def test_load_and_start_once(self):
        self.bridge.script_load({})
        name, _, callback = self.obs.obs_hotkey_register_frontend.call_args.args
        self.assertEqual(name, "pureytb.bilibili.start.v2")
        observed = []

        def click():
            observed.append((self.checks.autoFillStreamServer.Bool, self.checks.linkStreamLiveStart.Bool))
            self.bili.update_ui_interface_data()

        self.bili.ButtonFunction.button_function_start_live.side_effect = click
        callback(False)
        callback(True)
        callback(True)
        self.assertEqual(observed, [(True, True)])
        self.refresh.assert_not_called()
        self.assertIs(self.bili.update_ui_interface_data, self.refresh)
        self.assertFalse(self.checks.linkStreamLiveStart.Bool)
        self.assertFalse(self.checks.autoFillStreamServer.Bool)

    def test_reject_invalid_settings(self):
        self.obs.obs_data_get_string.return_value = "unknown"
        self.bridge.script_load({})
        self.obs.obs_hotkey_register_frontend.assert_not_called()

    def test_cannot_restart_or_start_another_scene(self):
        self.obs.obs_frontend_streaming_active.return_value = True
        self.bridge._start(True)
        self.obs.obs_frontend_streaming_active.return_value = False
        for status in [None, 1]:
            self.bili.get_live_status.return_value = status
            self.bridge._start(True)
        self.bili.get_live_status.return_value = 0
        self.obs.obs_source_get_name.return_value = "窗口采集"
        self.bridge._start(True)
        self.bili.ButtonFunction.button_function_start_live.assert_not_called()

    def test_restore_on_failure(self):
        self.bili.ButtonFunction.button_function_start_live.side_effect = ValueError("secret")
        self.bridge._start(True)
        self.assertIs(self.bili.update_ui_interface_data, self.refresh)
        self.assertFalse(self.checks.autoFillStreamServer.Bool)
        self.assertNotIn("secret", str(self.obs.script_log.call_args))

    def test_custom_scene_and_late_scene_change(self):
        self.start_request("Live 直播")
        self.obs.obs_source_get_name.side_effect = ["Live 直播", "另一个场景"]
        self.bridge._start(True)
        self.bili.ButtonFunction.button_function_start_live.assert_not_called()
        self.obs.obs_source_get_name.side_effect = None
        self.obs.obs_source_get_name.return_value = "Live 直播"
        self.bridge._start(True)
        self.bili.ButtonFunction.button_function_start_live.assert_called_once()
        self.bili.get_live_status.side_effect = [1, 0]
        self.assertEqual(self.stop_request("Live 直播"), "stopped")

    def test_missing_start_request_cannot_publish(self):
        self.bridge._start_file.unlink()
        self.bridge._start(True)
        self.bili.ButtonFunction.button_function_start_live.assert_not_called()

    def stop_request(self, name="转播"):
        self.bridge.script_load({})
        callbacks = {call.args[0]: call.args[2] for call in self.obs.obs_hotkey_register_frontend.call_args_list}
        callback = callbacks["pureytb.bilibili.stop.v2"]
        request = {"id": "test", "expires": time.time() + 30, "sceneName": name}
        self.bridge._stop_file.write_text(json.dumps(request), encoding="utf-8")
        with patch("time.sleep"):
            callback(False)
            callback(True)
            callback(True)
        reply = json.loads(self.bridge._stop_file.read_text(encoding="utf-8"))
        self.assertEqual(reply["id"], request["id"])
        return reply["result"]

    def test_stop_waits_for_room_and_resets_start_guard(self):
        self.bridge._last_start = time.monotonic()
        self.bili.get_live_status.side_effect = [1, 1, 0]
        self.assertEqual(self.stop_request(), "stopped")
        self.bili.ButtonFunction.button_function_stop_live.assert_called_once()
        self.assertEqual(self.bili.clear_cache.call_count, 3)
        self.assertIs(self.bili.update_ui_interface_data, self.refresh)
        self.assertEqual(self.bridge._last_start, -float("inf"))

    def test_already_offline_no_second_stop(self):
        self.assertEqual(self.stop_request(), "offline")
        self.bili.ButtonFunction.button_function_stop_live.assert_not_called()

    def test_unknown_status_is_not_offline(self):
        self.bili.get_live_status.return_value = None
        self.assertEqual(self.stop_request(), "unknown")
        self.bili.ButtonFunction.button_function_stop_live.assert_not_called()

    def test_still_live_after_button_success(self):
        self.bili.get_live_status.return_value = 1
        self.assertEqual(self.stop_request(), "unconfirmed")
        self.bili.ButtonFunction.button_function_stop_live.assert_called_once()

    def test_no_late_stop_after_restart(self):
        self.obs.obs_frontend_streaming_active.return_value = True
        self.bili.get_live_status.return_value = 1
        self.assertEqual(self.stop_request(), "changed")
        self.bili.ButtonFunction.button_function_stop_live.assert_not_called()

    def test_no_stop_without_current_request(self):
        self.bridge._stop(True)
        self.bridge._stop_file.write_text('{"id":"old","expires":0}', encoding="utf-8")
        self.bridge._stop(True)
        self.bili.get_live_status.assert_not_called()

    def test_stop_exception_does_not_leak_credentials(self):
        self.bili.get_live_status.return_value = 1
        self.bili.ButtonFunction.button_function_stop_live.side_effect = ValueError("secret")
        self.assertEqual(self.stop_request(), "unknown")
        self.assertIs(self.bili.update_ui_interface_data, self.refresh)
        self.assertNotIn("secret", str(self.obs.script_log.call_args))


if __name__ == "__main__":
    unittest.main()
