"""
Rubric Scoring Engine — Deterministic Python-based scoring from LLM-extracted evidence.

Architecture:
1. LLM extracts structured evidence per criterion (not scores).
2. Python applies deterministic rules to convert evidence → score.
3. Fresh LLM calls, but byte-identical scores via rule-based computation.

This mirrors the checklist scoring pattern: evidence extraction + Python scoring logic.
"""

import re
from typing import Any, Dict


# Evidence schema: each criterion asks for specific evidence items
EVIDENCE_EXTRACTION_SCHEMA = {
    "cost-and-fee-structure": {
        "description": "Administrative fees, pharmacy, stop loss, rebates, overall cost.",
        "evidence_fields": {
            "pharmacy_pricing_detail": "Does proposal detail pharmacy discount/rebate mechanisms?",
            "stop_loss_coverage": "Is stop-loss explained with specific triggers or percentages?",
            "administrative_fees": "Are administrative fees listed with dollar amounts?",
            "fee_schedule_completeness": "Is the fee schedule complete (not deferred to attachments)?",
            "comparative_analysis": "Does proposal include comparative cost analysis or benchmarking?",
        }
    },
    "provider-network-and-quality": {
        "description": "Ease of access, provider availability, network breadth, quality metrics.",
        "evidence_fields": {
            "network_size": "How many providers/centers are documented?",
            "geographic_coverage": "Does response document specific geographic areas or counties served?",
            "quality_metrics": "Are quality metrics, accreditations, or NCQA standards documented?",
            "access_guarantee": "Does proposal include specific access guarantees (distance, wait time)?",
            "specialty_coverage": "Are specialty providers and subspecialties addressed?",
        }
    },
    "service-model-account-management": {
        "description": "Customer service, claims processing, responsiveness.",
        "evidence_fields": {
            "claims_accuracy": "Specific claims accuracy target (e.g., 95%+) documented?",
            "response_time": "Are SLA/response times specified (e.g., 48 hours)?",
            "dedicated_contacts": "Named account team or dedicated contacts provided?",
            "escalation_process": "Is escalation procedure documented?",
            "references": "Are client references or case studies provided?",
        }
    },
    "reporting-transparency-admin": {
        "description": "Reporting, data access, admin tools.",
        "evidence_fields": {
            "reporting_frequency": "Is reporting cadence specified (monthly, quarterly)?",
            "data_access_platform": "Is analytics/reporting platform described?",
            "claims_data_availability": "Are claims data exports detailed?",
            "standard_reports": "Are standard report templates provided?",
            "custom_reporting": "Can custom reports be generated?",
        }
    },
    "financial-stability": {
        "description": "Financial ratings, statements, stability indicators.",
        "evidence_fields": {
            "financial_ratings": "Are credit ratings (S&P, Moody, Fitch) documented?",
            "audited_statements": "Are audited financial statements included?",
            "reserve_ratios": "Are reserve or solvency ratios specified?",
            "years_in_business": "How many years in business documented?",
            "market_position": "Is market share or geographic footprint documented?",
        }
    },
    "flexibility-education-value": {
        "description": "Wellness programs, plan flexibility, value-added services.",
        "evidence_fields": {
            "wellness_benefits": "Are wellness/incentive programs documented with dollar amounts?",
            "plan_flexibility": "Are plan design flexibilities (tiering, customization) offered?",
            "education_resources": "Employee education programs documented?",
            "performance_guarantees": "Are performance guarantees (SLAs) included?",
            "transparency_tools": "Are comparison/transparency tools provided?",
        }
    },
}


def score_criterion_from_evidence(
    criterion_id: str,
    evidence_dict: Dict[str, Any],
) -> int:
    """
    Deterministic scoring rule: convert extracted evidence → 0-100 score.
    
    Rules are data-driven: each evidence field presence → points.
    No LLM reasoning, no temperature variation — pure arithmetic.
    
    Note: criterion_id can be either short form (e.g., "cost-and-fee-structure")
    or long form (e.g., "cost-and-fee-structure-administrative-fees-pharmacy-...").
    We match based on the prefix.
    """
    
    # Normalize criterion_id to short form by matching prefix
    cid = criterion_id.lower().strip()
    
    if cid.startswith("cost-and-fee"):
        return _score_cost_and_fee(evidence_dict)
    elif cid.startswith("provider-network"):
        return _score_provider_network(evidence_dict)
    elif cid.startswith("service-model"):
        return _score_service_model(evidence_dict)
    elif cid.startswith("reporting"):
        return _score_reporting(evidence_dict)
    elif cid.startswith("financial"):
        return _score_financial(evidence_dict)
    elif cid.startswith("flexibility"):
        return _score_flexibility(evidence_dict)
    
    # Unknown criterion — default to 50 (neutral)
    return 50


def _score_cost_and_fee(evidence_dict: Dict[str, Any]) -> int:
    """Score Cost & Fee Structure criterion."""
    points = 0
    # Each evidence item is worth up to 20 points
    if evidence_dict.get("pharmacy_pricing_detail"):
        points += 20
    if evidence_dict.get("stop_loss_coverage"):
        points += 18
    if evidence_dict.get("administrative_fees"):
        points += 20
    if evidence_dict.get("fee_schedule_completeness"):
        points += 22
    if evidence_dict.get("comparative_analysis"):
        points += 20
    return min(100, points)


def _score_provider_network(evidence_dict: Dict[str, Any]) -> int:
    """Score Provider Network & Quality criterion."""
    points = 0
    # Network size scoring: points based on number of providers
    size = evidence_dict.get("network_size")
    if size:
        try:
            num = int(re.findall(r'\d+', str(size))[0]) if re.findall(r'\d+', str(size)) else 0
            if num >= 2000:
                points += 25
            elif num >= 1000:
                points += 20
            elif num >= 500:
                points += 15
            elif num >= 100:
                points += 10
            else:
                points += 5
        except:
            points += 8
    if evidence_dict.get("geographic_coverage"):
        points += 20
    if evidence_dict.get("quality_metrics"):
        points += 18
    if evidence_dict.get("access_guarantee"):
        points += 20
    if evidence_dict.get("specialty_coverage"):
        points += 17
    return min(100, points)


def _score_service_model(evidence_dict: Dict[str, Any]) -> int:
    """Score Service Model & Account Management criterion."""
    points = 0
    if evidence_dict.get("claims_accuracy"):
        points += 22
    if evidence_dict.get("response_time"):
        points += 20
    if evidence_dict.get("dedicated_contacts"):
        points += 18
    if evidence_dict.get("escalation_process"):
        points += 20
    if evidence_dict.get("references"):
        points += 20
    return min(100, points)


def _score_reporting(evidence_dict: Dict[str, Any]) -> int:
    """Score Reporting & Transparency criterion."""
    points = 0
    if evidence_dict.get("reporting_frequency"):
        points += 22
    if evidence_dict.get("data_access_platform"):
        points += 20
    if evidence_dict.get("claims_data_availability"):
        points += 20
    if evidence_dict.get("standard_reports"):
        points += 20
    if evidence_dict.get("custom_reporting"):
        points += 18
    return min(100, points)


def _score_financial(evidence_dict: Dict[str, Any]) -> int:
    """Score Financial Stability criterion."""
    points = 0
    if evidence_dict.get("financial_ratings"):
        rating = str(evidence_dict.get("financial_ratings", "")).lower()
        if "aa" in rating or "a+" in rating:
            points += 30
        elif "a" in rating:
            points += 25
        elif "bbb" in rating:
            points += 18
        else:
            points += 10
    if evidence_dict.get("audited_statements"):
        points += 25
    if evidence_dict.get("reserve_ratios"):
        points += 18
    if evidence_dict.get("years_in_business"):
        points += 15
    if evidence_dict.get("market_position"):
        points += 12
    return min(100, points)


def _score_flexibility(evidence_dict: Dict[str, Any]) -> int:
    """Score Flexibility & Value-Added Services criterion."""
    points = 0
    if evidence_dict.get("wellness_benefits"):
        points += 22
    if evidence_dict.get("plan_flexibility"):
        points += 20
    if evidence_dict.get("education_resources"):
        points += 18
    if evidence_dict.get("performance_guarantees"):
        points += 20
    if evidence_dict.get("transparency_tools"):
        points += 20
    return min(100, points)
