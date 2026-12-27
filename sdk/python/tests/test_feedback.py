import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import evalkit


class FeedbackTest(unittest.TestCase):
    def test_feedback(self):
        args = dict(trace_id="ab"*16, event_id="event-1", occurred_at=1234,
                    kind="rating", value="down", endpoint="http://localhost:3000")
        with patch("urllib.request.build_opener") as make:
            self.assertFalse(evalkit.feedback(**args, feedback_key="ek_"+"1"*64))
            make.assert_not_called()
            opener = make.return_value
            opener.open.return_value.__enter__.return_value.status = 202
            args["feedback_key"] = "ekf_"+"1"*64
            self.assertTrue(evalkit.feedback(**args))
            req = opener.open.call_args.args[0]
            self.assertTrue(req.full_url.endswith("/api/v1/feedback"))
            self.assertEqual(json.loads(req.data)["eventId"], "event-1")
            opener.open.side_effect = TimeoutError()
            self.assertFalse(evalkit.feedback(**args))
