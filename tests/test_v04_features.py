import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory

from geobim_sheet.agent import LLMConfig
from geobim_sheet.app import create_app
from geobim_sheet.rules import evaluate_clearance
from geobim_sheet.tools import ReviewWorkspace, export_review_package, open_project


class V04FeaturesTests(unittest.TestCase):
    def test_3d_vertical_clearance_distinguishes_conflict_ok_and_missing_depth(self):
        # 1. Pipe inside foundation depth -> vertical_conflict + violation
        conflict = evaluate_clearance(
            layer="water",
            distance_rev_a_m=1.0,
            distance_rev_b_m=0.0,
            intersects_rev_b=True,
            elevation_missing=False,
            buffer_m=30.0,
            bury_depth_m=1.9,
            diameter_mm=300,
            foundation_depth_m=2.5,
        )
        self.assertEqual(conflict["vertical_status"], "vertical_conflict")
        self.assertEqual(conflict["compliance_status"], "violation")
        self.assertLess(conflict["vertical_clearance_m"], 0.0)

        # 2. Deep culvert safely below foundation (> min_vertical_m=0.5) -> vertical_ok + warning (no false critical clash)
        deep_ok = evaluate_clearance(
            layer="water",
            distance_rev_a_m=1.0,
            distance_rev_b_m=0.0,
            intersects_rev_b=True,
            elevation_missing=False,
            buffer_m=30.0,
            bury_depth_m=4.0,
            diameter_mm=300,
            foundation_depth_m=2.5,
        )
        self.assertEqual(deep_ok["vertical_status"], "vertical_ok")
        self.assertEqual(deep_ok["compliance_status"], "warning")
        self.assertGreaterEqual(deep_ok["vertical_clearance_m"], 0.5)

        # 3. Missing bury depth -> 待核实高程 + never assumes safe
        unknown = evaluate_clearance(
            layer="slurry",
            distance_rev_a_m=0.0,
            distance_rev_b_m=0.0,
            intersects_rev_b=True,
            elevation_missing=True,
            buffer_m=30.0,
            bury_depth_m=None,
            foundation_depth_m=2.5,
        )
        self.assertEqual(unknown["vertical_status"], "待核实高程")
        self.assertEqual(unknown["compliance_status"], "violation")
        self.assertIsNone(unknown["vertical_clearance_m"])

    def test_bcf_21_archive_structure_and_ifc_guid_traceability(self):
        with TemporaryDirectory() as tmp:
            ws = ReviewWorkspace(tmp)
            opened = open_project(preset="mineworks", workspace=ws)
            exp = export_review_package(opened["project_id"], focus_asset_tag="SP-101", utility_layer="all", workspace=ws)
            bcf_info = next(f for f in exp["files"] if f["kind"] == "bcf")
            bcf_path = Path(bcf_info["path"])
            self.assertTrue(bcf_path.is_file())

            with zipfile.ZipFile(bcf_path, "r") as zf:
                names = zf.namelist()
                self.assertIn("bcf.version", names)
                ver_xml = ET.fromstring(zf.read("bcf.version"))
                self.assertEqual(ver_xml.attrib.get("VersionId"), "2.1")

                markups = [n for n in names if n.endswith("/markup.bcf")]
                viewpoints = [n for n in names if n.endswith("/viewpoint.bcfv")]
                self.assertEqual(len(markups), exp["issue_count"])
                self.assertEqual(len(viewpoints), exp["issue_count"])

                # Verify IFC GlobalId is linked inside viewpoint selection
                vp_text = zf.read(viewpoints[0]).decode("utf-8")
                self.assertIn("IfcGuid=", vp_text)
                self.assertIn("OrthogonalCamera", vp_text)

                # Verify 待核实高程 appears inside BCF descriptions
                all_markup_text = "\n".join(zf.read(m).decode("utf-8") for m in markups)
                self.assertIn("待核实高程", all_markup_text)
                self.assertIn("MINE-CLR-SLURRY-01", all_markup_text)

    def test_web_agent_returns_interactive_map_preview_and_bcf_download(self):
        with TemporaryDirectory() as tmp:
            app = create_app(data_dir=tmp, llm_config=LLMConfig("demo", "", "deterministic-demo-planner", ""))
            client = app.test_client()
            resp = client.post(
                "/api/agent/tasks",
                json={
                    "scenario": "mineworks",
                    "instruction": "对比这两版选矿厂设计，检查渣浆泵房附近全部管线与边坡需要复核的项目，生成对照图和问题清单。",
                },
            )
            self.assertEqual(resp.status_code, 201, resp.json)
            task = resp.json
            self.assertIn("map_preview", task)
            mp = task["map_preview"]
            self.assertEqual(mp["crs"], "EPSG:4547")
            self.assertEqual(mp["focus_tag"], "SP-101")
            self.assertGreaterEqual(len(mp["moved"]), 2)
            self.assertGreaterEqual(len(mp["utilities"]), 5)

            bcf_art = next(a for a in task["artifacts"] if a["kind"] == "bcf")
            dl = client.get(bcf_art["download_url"])
            self.assertEqual(dl.status_code, 200)
            self.assertTrue(dl.data.startswith(b"PK"))
            dl.close()


if __name__ == "__main__":
    unittest.main()
