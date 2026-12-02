"""Standards-compliant BCF 2.1 (.bcfzip) exporter for BIM coordination tools (Revit/Navisworks/Solibri)."""

from __future__ import annotations

import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from io import BytesIO


def _xml_bytes(root: ET.Element) -> bytes:
    ET.indent(root, space="  ")
    return b'<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding="utf-8")


def _build_markup(topic_guid: str, row: dict, now_iso: str) -> bytes:
    markup = ET.Element("Markup")

    # Header referencing Rev A & Rev B IFC files
    header = ET.SubElement(markup, "Header")
    for key in ("rev_b_file", "rev_a_file"):
        fname = row.get(key)
        if fname:
            f_el = ET.SubElement(header, "File", {"IsExternal": "true"})
            ET.SubElement(f_el, "Filename").text = str(fname)
            ET.SubElement(f_el, "Date").text = now_iso

    priority_map = {"critical": "Critical", "high": "High", "medium": "Normal", "low": "Low"}
    topic = ET.SubElement(
        markup,
        "Topic",
        {
            "Guid": topic_guid,
            "TopicType": str(row.get("category") or "Review"),
            "TopicStatus": str(row.get("status") or "Open"),
        },
    )
    title_parts = [row.get("issue_id", ""), row.get("asset_tag", ""), row.get("utility_id", ""), row.get("status", "")]
    title = " · ".join(str(p) for p in title_parts if p)
    ET.SubElement(topic, "ReferenceLink").text = f"project:{row.get('project_id', '')}"
    ET.SubElement(topic, "Title").text = title or "GeoBIM Review Issue"
    ET.SubElement(topic, "Priority").text = priority_map.get(str(row.get("severity", "")).lower(), "Normal")
    ET.SubElement(topic, "CreationDate").text = now_iso
    ET.SubElement(topic, "CreationAuthor").text = "GeoBIM Revision Review Agent"
    desc_lines = [
        f"Summary: {row.get('summary', '')}",
        f"Rule: {row.get('rule_code', '')} | Compliance: {row.get('compliance_status', '')}",
        f"Asset: {row.get('asset_tag', '')} ({row.get('asset_name', '')}) | Rev A GUID: {row.get('rev_a_guid', '')} | Rev B GUID: {row.get('rev_b_guid', '')}",
        f"CRS: {row.get('crs', '')} | GIS Source: {row.get('gis_file', '')} ({row.get('gis_layer', '')})",
        f"Elevation / Bury Depth: {row.get('elevation_note', '')} | Vertical Status: {row.get('vertical_status', '')}",
        f"Recommended Action: {row.get('recommended_action', '')}",
    ]
    ET.SubElement(topic, "Description").text = "\n".join(desc_lines)

    vp_guid = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"{topic_guid}:viewpoint"))
    vp = ET.SubElement(markup, "Viewpoints", {"Guid": vp_guid})
    ET.SubElement(vp, "Viewpoint").text = "viewpoint.bcfv"

    return _xml_bytes(markup), vp_guid


def _build_viewpoint(vp_guid: str, row: dict, center_xy: tuple[float, float]) -> bytes:
    vis = ET.Element("VisualizationInfo", {"Guid": vp_guid})
    components = ET.SubElement(vis, "Components")
    selection = ET.SubElement(components, "Selection")
    seen_guids = set()
    for field in ("rev_b_guid", "rev_a_guid"):
        for g in str(row.get(field) or "").split(";"):
            g = g.strip()
            if g and g not in seen_guids:
                seen_guids.add(g)
                ET.SubElement(selection, "Component", {"IfcGuid": g})

    # Top-down orthographic plan camera centered on the focus asset
    cam = ET.SubElement(vis, "OrthogonalCamera")
    pos = ET.SubElement(cam, "CameraViewPoint")
    ET.SubElement(pos, "X").text = f"{center_xy[0]:.3f}"
    ET.SubElement(pos, "Y").text = f"{center_xy[1]:.3f}"
    ET.SubElement(pos, "Z").text = "80.000"
    direction = ET.SubElement(cam, "CameraDirection")
    ET.SubElement(direction, "X").text = "0.0"
    ET.SubElement(direction, "Y").text = "0.0"
    ET.SubElement(direction, "Z").text = "-1.0"
    up = ET.SubElement(cam, "CameraUpVector")
    ET.SubElement(up, "X").text = "0.0"
    ET.SubElement(up, "Y").text = "1.0"
    ET.SubElement(up, "Z").text = "0.0"
    ET.SubElement(cam, "ViewToWorldScale").text = "60.0"

    return _xml_bytes(vis)


def bcf_zip_bytes(rows: list[dict], *, project_id: str, center_xy: tuple[float, float] = (0.0, 0.0)) -> bytes:
    """Package all review issues into a valid BCF 2.1 .bcfzip archive."""
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    version_el = ET.Element("Version", {"VersionId": "2.1"})
    ET.SubElement(version_el, "DetailedVersion").text = "2.1"

    buf = BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("bcf.version", _xml_bytes(version_el))
        for index, row in enumerate(rows, start=1):
            seed = f"{project_id}:{row.get('issue_id', index)}:{row.get('rev_b_guid', '')}:{row.get('utility_id', '')}"
            topic_guid = str(uuid.uuid5(uuid.NAMESPACE_DNS, seed))
            markup_xml, vp_guid = _build_markup(topic_guid, row, now_iso)
            vp_xml = _build_viewpoint(vp_guid, row, center_xy)
            zf.writestr(f"{topic_guid}/markup.bcf", markup_xml)
            zf.writestr(f"{topic_guid}/viewpoint.bcfv", vp_xml)
    return buf.getvalue()
