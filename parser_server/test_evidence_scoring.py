"""Test the evidence-based rubric scoring"""
import json
import sys
import os
from pathlib import Path

# Add current dir to path
sys.path.insert(0, str(Path(__file__).parent))

# Test the scoring engine directly
from rubric_scoring_engine import score_criterion_from_evidence, EVIDENCE_EXTRACTION_SCHEMA

def test_scoring_engine():
    """Test the scoring engine with sample evidence"""
    
    print("=" * 60)
    print("Testing Evidence-Based Scoring Engine")
    print("=" * 60)
    
    # Test cost-and-fee-structure criterion
    evidence_cost = {
        "pharmacy_pricing_detail": "Volume-based rebates with tiered discounts",
        "stop_loss_coverage": "85% stop-loss at $100,000 per individual",
        "administrative_fees": "$2.50 PEPM + claims admin",
        "fee_schedule_completeness": "Complete fee schedule included in Exhibit A",
        "comparative_analysis": "Benchmarking against industry standards included",
    }
    
    score_cost = score_criterion_from_evidence("cost-and-fee-structure", evidence_cost)
    print(f"\nCost & Fee Structure Score (all fields present): {score_cost}")
    assert 95 <= score_cost <= 100, f"Expected 95-100, got {score_cost}"
    
    # Test with partial evidence
    evidence_cost_partial = {
        "pharmacy_pricing_detail": "Volume-based rebates",
        "stop_loss_coverage": None,
        "administrative_fees": "$2.50 PEPM",
        "fee_schedule_completeness": None,
        "comparative_analysis": None,
    }
    
    score_cost_partial = score_criterion_from_evidence("cost-and-fee-structure", evidence_cost_partial)
    print(f"Cost & Fee Structure Score (partial fields): {score_cost_partial}")
    assert 30 <= score_cost_partial <= 50, f"Expected 30-50, got {score_cost_partial}"
    
    # Test provider-network criterion
    evidence_network = {
        "network_size": "3500 providers",
        "geographic_coverage": "50 states, all major metro areas",
        "quality_metrics": "NCQA accredited, 95%+ member satisfaction",
        "access_guarantee": "PCP within 15 miles, specialist within 30 miles",
        "specialty_coverage": "200+ specialty types including telehealth",
    }
    
    score_network = score_criterion_from_evidence("provider-network-and-quality", evidence_network)
    print(f"\nProvider Network Score (all fields present): {score_network}")
    assert 95 <= score_network <= 100, f"Expected 95-100, got {score_network}"
    
    # Test financial-stability
    evidence_financial = {
        "financial_ratings": "A+ from S&P",
        "audited_statements": "2023 audited statements included",
        "reserve_ratios": "300%+ reserve ratio",
        "years_in_business": "40 years serving employers",
        "market_position": "#2 national carrier with 50M lives covered",
    }
    
    score_financial = score_criterion_from_evidence("financial-stability", evidence_financial)
    print(f"Financial Stability Score (all fields present): {score_financial}")
    assert 90 <= score_financial <= 100, f"Expected 90-100, got {score_financial}"
    
    # Test with no evidence
    evidence_empty = {
        field: None for field in EVIDENCE_EXTRACTION_SCHEMA["cost-and-fee-structure"]["evidence_fields"]
    }
    
    score_empty = score_criterion_from_evidence("cost-and-fee-structure", evidence_empty)
    print(f"\nCost & Fee Structure Score (no evidence): {score_empty}")
    assert score_empty == 0, f"Expected 0, got {score_empty}"
    
    print("\n" + "=" * 60)
    print("✅ All tests passed!")
    print("=" * 60)

if __name__ == "__main__":
    test_scoring_engine()
