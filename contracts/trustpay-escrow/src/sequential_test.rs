#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, String, Vec};
use soroban_sdk::token;

#[test]
fn test_sequential_mode_defaults_false_and_allows_parallel_submission() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, TrustPayEscrow);
    let escrow_client = TrustPayEscrowClient::new(&env, &contract_id);

    let client_addr = Address::generate(&env);
    let freelancer_addr = Address::generate(&env);
    let arbiter_addr = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract(token_admin);
    token::StellarAssetClient::new(&env, &token_contract).mint(&client_addr, &1000);

    let mut amounts = Vec::new(&env);
    amounts.push_back(500);
    amounts.push_back(500);

    let p_id = escrow_client.create_project(
        &client_addr,
        &Some(freelancer_addr),
        &arbiter_addr,
        &token_contract,
        &amounts,
        &false,
    );

    assert!(!escrow_client.get_project(&p_id).sequential_milestones);

    let hash0 = String::from_str(&env, "ipfs://QmParallelMilestone0");
    let hash1 = String::from_str(&env, "ipfs://QmParallelMilestone1");
    escrow_client.submit_milestone(&p_id, &1, &hash1);
    escrow_client.submit_milestone(&p_id, &0, &hash0);

    let project = escrow_client.get_project(&p_id);
    assert_eq!(project.milestones.get(0).unwrap().state, MilestoneState::Submitted);
    assert_eq!(project.milestones.get(1).unwrap().state, MilestoneState::Submitted);
}

#[test]
fn test_sequential_mode_requires_previous_milestone_approval() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, TrustPayEscrow);
    let escrow_client = TrustPayEscrowClient::new(&env, &contract_id);

    let client_addr = Address::generate(&env);
    let freelancer_addr = Address::generate(&env);
    let arbiter_addr = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract(token_admin);
    token::StellarAssetClient::new(&env, &token_contract).mint(&client_addr, &1000);

    let mut amounts = Vec::new(&env);
    amounts.push_back(500);
    amounts.push_back(500);

    let p_id = escrow_client.create_project(
        &client_addr,
        &Some(freelancer_addr),
        &arbiter_addr,
        &token_contract,
        &amounts,
        &false,
    );

    escrow_client.set_sequential_mode(&p_id, &true);
    assert!(escrow_client.get_project(&p_id).sequential_milestones);

    let hash0 = String::from_str(&env, "ipfs://QmSequentialMilestone0");
    let hash1 = String::from_str(&env, "ipfs://QmSequentialMilestone1");

    // Milestone 1 cannot be submitted before Milestone 0 is approved.
    assert!(escrow_client.try_submit_milestone(&p_id, &1, &hash1).is_err());

    escrow_client.submit_milestone(&p_id, &0, &hash0);
    escrow_client.approve_milestone(&p_id, &0, &None);

    // The same submission succeeds immediately after Milestone 0 is approved.
    escrow_client.submit_milestone(&p_id, &1, &hash1);
    let project = escrow_client.get_project(&p_id);
    assert_eq!(project.milestones.get(1).unwrap().state, MilestoneState::Submitted);
}
