"""End-to-end test of evidence-based rubric scoring with real RFP data"""
import os
import sys
from pathlib import Path
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from parse_file import (
    parse_file,
    score_with_rubric_llm,
    _parse_rubric_criteria,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
SPOTSYLVANIA_RUBRIC = REPO_ROOT / "source_files" / "RFP Scoring" / "Scoring_Rubric_Spotsylvania.docx"
SPOTSYLVANIA_RESPONSE = (
    REPO_ROOT
    / "source_files"
    / "RFP Scoring"
    / "ID 32a1 - Spotsylvania Responses"
    / "ID 32a1 - Spotsylvania_County_Public_Schools_-_2027_-_KPMAS_-_RFP_FINAL.docx"
)


def test_spotsylvania_rubric_parses_offline_if_present():
    if not SPOTSYLVANIA_RUBRIC.exists():
        pytest.skip("Spotsylvania rubric fixture not present")
    rubric_result = parse_file(str(SPOTSYLVANIA_RUBRIC), SPOTSYLVANIA_RUBRIC.read_bytes())
    assert not rubric_result.get("error")
    criteria = _parse_rubric_criteria(rubric_result.get("text", ""))
    assert len(criteria) >= 4
    assert sum(int(c.get("weight", 0)) for c in criteria) > 0


@pytest.mark.skipif(
    os.getenv("RUN_LIVE_LLM_TESTS") != "1",
    reason="Live Azure LLM test; set RUN_LIVE_LLM_TESTS=1 to run",
)
def test_evidence_based_scoring_spotsylvania():
    """Test evidence-based scoring with Spotsylvania RFP (requires live Azure LLM)"""
    if not SPOTSYLVANIA_RUBRIC.exists() or not SPOTSYLVANIA_RESPONSE.exists():
        pytest.skip("Spotsylvania RFP fixtures not present")

    rubric_text = parse_file(str(SPOTSYLVANIA_RUBRIC), SPOTSYLVANIA_RUBRIC.read_bytes()).get("text", "")
    response_text = parse_file(str(SPOTSYLVANIA_RESPONSE), SPOTSYLVANIA_RESPONSE.read_bytes()).get("text", "")
    criteria = _parse_rubric_criteria(rubric_text)
    assert len(criteria) >= 4

    scores_list = []
    for _ in range(3):
        result = score_with_rubric_llm(
            response_text=response_text,
            rubric_text=rubric_text,
            file_names=[SPOTSYLVANIA_RESPONSE.name],
            rubric_file_name=SPOTSYLVANIA_RUBRIC.name,
            provider="gpt",
            session_id="",
        )
        scores = [c.get("score") for c in result.get("criteria", []) if c.get("score") is not None]
        scores_list.append(scores)

    assert scores_list[1] == scores_list[0]
    assert scores_list[2] == scores_list[0]

