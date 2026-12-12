"""在模拟 OBS 和 B 站接口上测试，绝不连接真实直播间。"""

import importlib.util
import sys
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

    def test_load_and_start_once(self):
        self.bridge.script_load({})
        name, _, callback = self.obs.obs_hotkey_register_frontend.call_args.args
        self.assertEqual(name, "pureytb.bilibili.start")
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


if __name__ == "__main__":
    unittest.main()
