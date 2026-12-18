#![no_std]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token, Address, Env, String, Vec,
};

#[cfg(test)]
mod test;

#[cfg(test)]
mod sequential_test;

pub const MAX_BATCH_APPROVALS: u32 = 20;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ProjectState {
    Active,
    Disputed,
    Completed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MilestoneState {
    Pending,
    Submitted,
    InRevision,
    Approved,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Milestone {
    pub amount: i128,
    pub state: MilestoneState,
    pub submitted_at: u64,
    pub deliverable_hash: Option<String>,
    pub revisions_remaining: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeRulingProposal {
    pub client_amount: i128,
    pub freelancer_amount: i128,
    pub votes: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Project {
    pub client: Address,
    pub freelancer: Option<Address>,
    pub arbiter: Address,
    pub token: Address,
    pub total_amount: i128,
    pub remaining_amount: i128,
    pub milestones: Vec<Milestone>,
    pub state: ProjectState,
    pub yield_enabled: bool,
    pub principal_liquid: i128,
    pub principal_blend: i128,
    pub accrued_yield: i128,
    pub arbiters: Vec<Address>,
    pub dispute_raised_at: u64,
    pub use_global_arbiter_pool: bool,
    pub sequential_milestones: bool,
    pub deadline: Option<u64>,
    pub recipients: Option<Vec<RecipientShare>>,
}

#[contracttype]
pub enum DataKey {
    Project(u64),
    ProjectCount,
    Admin,
    Oracle,
    Treasury,
    ApprovedArbiters,
    DisputeProposal(u64),
    LockedLiability(Address),
    ClaimablePayout(Address, Address),
    TotalClaimable(Address),
}

#[contract]
pub struct TrustPayEscrow;

#[contractimpl]
impl TrustPayEscrow {
    pub fn initialize(env: Env, admin: Address, oracle: Option<Address>) {
        assert!(!env.storage().persistent().has(&DataKey::Admin), "Already initialized");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Admin, &admin);
        env.storage().persistent().set(&DataKey::Treasury, &admin);
        if let Some(o) = oracle {
            env.storage().persistent().set(&DataKey::Oracle, &o);
        }
    }

    pub fn set_admin(env: Env, new_admin: Address) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Admin, &new_admin);
    }

    pub fn set_oracle(env: Env, oracle: Address) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Oracle, &oracle);
    }

    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Admin)
    }

    pub fn get_oracle(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Oracle)
    }

    pub fn set_treasury(env: Env, treasury: Address) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        env.storage().persistent().set(&DataKey::Treasury, &treasury);
    }

    pub fn get_treasury(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Treasury)
    }

    pub fn set_approved_arbiters(env: Env, arbiters: Vec<Address>) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        assert!(arbiters.len() > 0, "Approved arbiters list cannot be empty");
        env.storage().persistent().set(&DataKey::ApprovedArbiters, &arbiters);
    }

    pub fn get_approved_arbiters(env: Env) -> Vec<Address> {
        env.storage().persistent().get(&DataKey::ApprovedArbiters).unwrap_or_else(|| Vec::new(&env))
    }

    pub fn add_approved_arbiter(env: Env, arbiter: Address) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        let mut list: Vec<Address> = env.storage().persistent().get(&DataKey::ApprovedArbiters).unwrap_or_else(|| Vec::new(&env));
        for existing in list.iter() {
            if existing == arbiter {
                return;
            }
        }
        list.push_back(arbiter);
        env.storage().persistent().set(&DataKey::ApprovedArbiters, &list);
    }

    pub fn remove_approved_arbiter(env: Env, arbiter: Address) {
        let admin: Address = env.storage().persistent().get(&DataKey::Admin).expect("Admin not set");
        admin.require_auth();
        let list: Vec<Address> = env.storage().persistent().get(&DataKey::ApprovedArbiters).unwrap_or_else(|| Vec::new(&env));
        let mut new_list = Vec::new(&env);
        for existing in list.iter() {
            if existing != arbiter {
                new_list.push_back(existing);
            }
        }
        env.storage().persistent().set(&DataKey::ApprovedArbiters, &new_list);
    }

    pub fn set_project_arbiters(env: Env, project_id: u64, arbiters: Vec<Address>) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        if let Some(ref freelancer) = project.freelancer {
            freelancer.require_auth();
        }
        assert!(arbiters.len() >= 2, "Must specify at least 2 arbiters for multisig panel");
        assert!(project.state == ProjectState::Active, "Project is not active");

        project.arbiters = arbiters.clone();
        if let Some(first) = arbiters.get(0) {
            project.arbiter = first;
        }
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("arbiters")),
            (project_id, arbiters),
        );
    }

    /// Opts a project into (or out of) the global ApprovedArbiters pool.
    /// When disabled (the default), only the project's own arbiters may rule.
    pub fn set_use_global_arbiter_pool(env: Env, project_id: u64, enabled: bool) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        project.use_global_arbiter_pool = enabled;
        env.storage().persistent().set(&DataKey::Project(project_id), &project);
    }

    /// Enables or disables sequential milestone submission for an active project.
    /// When enabled, milestone `k` cannot be submitted until milestone `k - 1` is approved.
    pub fn set_sequential_mode(env: Env, project_id: u64, enabled: bool) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        project.sequential_milestones = enabled;
        env.storage().persistent().set(&DataKey::Project(project_id), &project);
    }

    pub fn is_authorized_arbiter(env: Env, project_id: u64, arbiter: Address) -> bool {
        let project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        check_authorized_arbiter(&env, &project, &arbiter)
    }

    pub fn create_project_multisig(
        env: Env,
        client: Address,
        freelancer: Option<Address>,
        arbiters: Vec<Address>,
        token: Address,
        milestone_amounts: Vec<i128>,
        yield_enabled: bool,
    ) -> u64 {
        assert!(arbiters.len() >= 2, "Must specify at least 2 arbiters for multisig panel");
        let primary_arbiter = arbiters.get(0).unwrap();
        let project_id = Self::create_project(
            env.clone(),
            client,
            freelancer,
            primary_arbiter,
            token,
            milestone_amounts,
            yield_enabled,
        );
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.arbiters = arbiters;
        env.storage().persistent().set(&DataKey::Project(project_id), &project);
        project_id
    }

    pub fn create_project(
        env: Env,
        client: Address,
        freelancer: Option<Address>,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
        yield_enabled: bool,
    ) -> u64 {
        client.require_auth();

        let mut total_amount: i128 = 0;
        let mut milestones = Vec::new(&env);
        
        for amount in milestone_amounts.iter() {
            assert!(amount > 0, "Milestone amount must be positive");
            total_amount = total_amount.checked_add(amount).expect("Total amount overflow");
            milestones.push_back(Milestone {
                amount,
                state: MilestoneState::Pending,
                submitted_at: 0,
                deliverable_hash: None,
                revisions_remaining: 2,
            });
        }

        assert!(total_amount > 0, "Project must have positive total amount");

        // Transfer total funds from client to contract
        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&client, &env.current_contract_address(), &total_amount);
        add_locked_liability(&env, &token, total_amount);
        assert_token_solvency(&env, &token);

        // Principal split calculation (overflow-safe 70/30)
        let (principal_blend, principal_liquid) = if yield_enabled {
            split_70_30(total_amount)
        } else {
            (0, total_amount)
        };

        let mut arbiters = Vec::new(&env);
        arbiters.push_back(arbiter.clone());

        let project = Project {
            client: client.clone(),
            freelancer,
            arbiter,
            token,
            total_amount,
            remaining_amount: total_amount,
            milestones,
            state: ProjectState::Active,
            yield_enabled,
            principal_liquid,
            principal_blend,
            accrued_yield: 0,
            arbiters,
            dispute_raised_at: 0,
            use_global_arbiter_pool: false,
            sequential_milestones: false,
            deadline: None,
            recipients: None,
        };

        let count: u64 = env.storage().persistent().get(&DataKey::ProjectCount).unwrap_or(0);
        let project_id = count.checked_add(1).expect("Project ID overflow");
        
        env.storage().persistent().set(&DataKey::Project(project_id), &project);
        env.storage().persistent().set(&DataKey::ProjectCount, &project_id);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("created")),
            (project_id, client, total_amount),
        );
        
        project_id
    }

    /// Creates a collaborative squad project with multi-recipient basis-point payout splits.
    /// The first recipient in `recipients` is assigned as the lead freelancer (`project.freelancer`)
    /// and receives any deterministic rounding remainder stroops so `sum(transfers) == payout_amount`.
    pub fn create_collaborative_project(
        env: Env,
        client: Address,
        recipients: Vec<RecipientShare>,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
        yield_enabled: bool,
    ) -> u64 {
        validate_recipients(&recipients);
        let lead = recipients.get(0).unwrap().address;
        let project_id = Self::create_project(
            env.clone(),
            client,
            Some(lead),
            arbiter,
            token,
            milestone_amounts,
            yield_enabled,
        );
        let mut project: Project = env
            .storage()
            .persistent()
            .get(&DataKey::Project(project_id))
            .unwrap();
        project.recipients = Some(recipients.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("squad")),
            (project_id, recipients),
        );

        project_id
    }

    /// Configures or updates multi-recipient basis-point payout splits on an active project.
    /// Requires client authorization, plus current lead freelancer co-signature once assigned.
    pub fn set_project_recipients(env: Env, project_id: u64, recipients: Vec<RecipientShare>) {
        validate_recipients(&recipients);
        let mut project: Project = env
            .storage()
            .persistent()
            .get(&DataKey::Project(project_id))
            .unwrap();
        project.client.require_auth();
        if let Some(ref freelancer) = project.freelancer {
            freelancer.require_auth();
        }
        assert!(project.state == ProjectState::Active, "Project is not active");

        let lead = recipients.get(0).unwrap().address;
        project.freelancer = Some(lead);
        project.recipients = Some(recipients.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("squad")),
            (project_id, recipients),
        );
    }

    pub fn get_project_recipients(env: Env, project_id: u64) -> Option<Vec<RecipientShare>> {
        let project: Project = env
            .storage()
            .persistent()
            .get(&DataKey::Project(project_id))
            .unwrap();
        project.recipients
    }

    /// Creates a project with an optional on-chain deadline timestamp.
    pub fn create_project_with_deadline(
        env: Env,
        client: Address,
        freelancer: Option<Address>,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
        yield_enabled: bool,
        deadline: Option<u64>,
    ) -> u64 {
        if let Some(d) = deadline {
            assert!(d > env.ledger().timestamp(), "Deadline must be in the future");
        }
        let project_id = Self::create_project(
            env.clone(),
            client,
            freelancer,
            arbiter,
            token,
            milestone_amounts,
            yield_enabled,
        );
        if deadline.is_some() {
            let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
            project.deadline = deadline;
            env.storage().persistent().set(&DataKey::Project(project_id), &project);
        }
        project_id
    }

    /// Sets or extends the on-chain project deadline forward. Only callable by project.client.
    pub fn extend_deadline(env: Env, project_id: u64, new_deadline: u64) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        assert!(new_deadline > env.ledger().timestamp(), "Deadline must be in the future");

        if let Some(current_deadline) = project.deadline {
            assert!(new_deadline > current_deadline, "New deadline must be later than current deadline");
        }

        project.deadline = Some(new_deadline);
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("deadline")),
            (project_id, new_deadline),
        );
    }

    /// Allows the client to reclaim remaining unsubmitted Pending milestone funds after
    /// deadline + 7-day grace period, provided no milestone is currently Submitted for review.
    pub fn claim_expired_pending_funds(env: Env, project_id: u64) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");

        let deadline = project.deadline.expect("Project deadline not set");
        let grace_period: u64 = 7 * 24 * 60 * 60; // 7 days in seconds (604,800s)
        let expiry = deadline.checked_add(grace_period).expect("Timestamp overflow");
        assert!(
            env.ledger().timestamp() > expiry,
            "Deadline grace period has not elapsed"
        );

        let mut pending_refund: i128 = 0;
        for m in project.milestones.iter() {
            assert!(
                m.state != MilestoneState::Submitted,
                "Cannot claim while a milestone is submitted for review"
            );
            if m.state == MilestoneState::Pending || m.state == MilestoneState::InRevision {
                pending_refund = pending_refund.checked_add(m.amount).expect("Refund overflow");
            }
        }

        assert!(
            pending_refund > 0 && pending_refund <= project.remaining_amount,
            "No pending funds to refund"
        );

        project.remaining_amount = project
            .remaining_amount
            .checked_sub(pending_refund)
            .expect("Remaining balance underflow");
        project.state = ProjectState::Completed;

        push_or_escrow_payout(&env, &project.token, &project.client, pending_refund);

        let mut total_out = pending_refund;
        if project.yield_enabled && project.accrued_yield > 0 {
            let (client_yield, platform_yield) = split_70_30(project.accrued_yield);
            if client_yield > 0 {
                push_or_escrow_payout(&env, &project.token, &project.client, client_yield);
            }
            if platform_yield > 0 {
                let platform_recipient = treasury_recipient(&env);
                push_or_escrow_payout(&env, &project.token, &platform_recipient, platform_yield);
            }
            total_out = total_out
                .checked_add(project.accrued_yield)
                .expect("Total out overflow");
            project.accrued_yield = 0;
        }

        sub_locked_liability(&env, &project.token, total_out);
        assert_token_solvency(&env, &project.token);

        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("expired")),
            (project_id, pending_refund),
        );
    }

    /// Atomic deposit-on-award (Option A): locks funds and binds winning freelancer in one atomic transaction.
    pub fn lock_escrow(
        env: Env,
        client: Address,
        freelancer: Address,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
        yield_enabled: bool,
    ) -> u64 {
        Self::create_project(
            env,
            client,
            Some(freelancer),
            arbiter,
            token,
            milestone_amounts,
            yield_enabled,
        )
    }

    /// Assigns the winning freelancer to an upfront-funded unassigned project (Option B).
    pub fn assign_freelancer(
        env: Env,
        project_id: u64,
        freelancer: Address,
    ) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        assert!(project.freelancer.is_none(), "Freelancer already assigned");

        project.freelancer = Some(freelancer.clone());
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("assigned")),
            (project_id, freelancer),
        );
    }

    /// Cancels an unassigned project and refunds 100% of deposited escrow funds to the client.
    /// Only callable by the client before any freelancer has been assigned.
    pub fn cancel_unassigned_project(env: Env, project_id: u64) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        assert!(project.freelancer.is_none(), "Cannot cancel once freelancer is assigned");

        let refund_amount = project.remaining_amount;
        assert!(refund_amount > 0, "No funds to refund");

        project.remaining_amount = 0;
        project.state = ProjectState::Completed;

        let token_client = token::Client::new(&env, &project.token);
        token_client.transfer(&env.current_contract_address(), &project.client, &refund_amount);

        let mut total_out = refund_amount;
        if project.yield_enabled && project.accrued_yield > 0 {
            token_client.transfer(&env.current_contract_address(), &project.client, &project.accrued_yield);
            total_out = total_out
                .checked_add(project.accrued_yield)
                .expect("Total out overflow");
            project.accrued_yield = 0;
        }

        sub_locked_liability(&env, &project.token, total_out);
        assert_token_solvency(&env, &project.token);

        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("cancelled")),
            (project_id, refund_amount),
        );
    }

    pub fn get_project(env: Env, project_id: u64) -> Project {
        env.storage().persistent().get(&DataKey::Project(project_id)).unwrap()
    }

    pub fn get_locked_liability(env: Env, token: Address) -> i128 {
        get_locked_liability(&env, &token)
    }

    pub fn get_claimable_payout(env: Env, recipient: Address, token: Address) -> i128 {
        get_claimable_payout(&env, &recipient, &token)
    }

    pub fn get_total_claimable(env: Env, token: Address) -> i128 {
        get_total_claimable(&env, &token)
    }

    /// Withdraws an escrowed pull-fallback payout credited when a direct push transfer failed
    /// (e.g. due to a frozen account, revoked authorization, or missing trustline on a regulated SAC).
    /// Requires `recipient.require_auth()`. Optionally routes funds to `alternate_destination`.
    pub fn claim_pending_payout(
        env: Env,
        recipient: Address,
        token: Address,
        alternate_destination: Option<Address>,
    ) -> i128 {
        recipient.require_auth();

        let amount = get_claimable_payout(&env, &recipient, &token);
        assert!(amount > 0, "No claimable payout found");

        let destination = alternate_destination.unwrap_or_else(|| recipient.clone());

        // Checks-effects-interactions: clear storage liabilities before external token transfer
        env.storage()
            .persistent()
            .remove(&DataKey::ClaimablePayout(recipient.clone(), token.clone()));
        sub_total_claimable(&env, &token, amount);

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&env.current_contract_address(), &destination, &amount);

        assert_token_solvency(&env, &token);

        env.events().publish(
            (symbol_short!("payout"), symbol_short!("claimed")),
            (recipient, destination, token, amount),
        );

        amount
    }

    pub fn accrue_yield(env: Env, caller: Address, project_id: u64, yield_amount: i128) {
        caller.require_auth();
        assert!(yield_amount > 0, "Yield amount must be positive");

        let admin_opt: Option<Address> = env.storage().persistent().get(&DataKey::Admin);
        let oracle_opt: Option<Address> = env.storage().persistent().get(&DataKey::Oracle);

        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();

        let is_oracle = oracle_opt.as_ref().map_or(false, |o| o == &caller);
        let is_admin = admin_opt.as_ref().map_or(false, |a| a == &caller);

        assert!(
            is_oracle || (oracle_opt.is_none() && is_admin),
            "Caller not authorized oracle or admin"
        );
        assert!(project.yield_enabled, "Yield not enabled for project");
        assert!(project.state == ProjectState::Active || project.state == ProjectState::Disputed, "Project not active or disputed");

        let token_client = token::Client::new(&env, &project.token);
        token_client.transfer(&caller, &env.current_contract_address(), &yield_amount);

        project.accrued_yield = project.accrued_yield.checked_add(yield_amount).expect("Yield overflow");
        add_locked_liability(&env, &project.token, yield_amount);
        assert_token_solvency(&env, &project.token);
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("yield"), symbol_short!("accrued")),
            (project_id, yield_amount),
        );
    }

    pub fn set_milestone_revision_limit(
        env: Env,
        project_id: u64,
        milestone_index: u32,
        revision_limit: u32,
    ) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        let mut milestone = project.milestones.get(milestone_index).unwrap();
        assert!(milestone.state == MilestoneState::Pending, "Milestone must be pending");
        milestone.revisions_remaining = revision_limit;
        project.milestones.set(milestone_index, milestone);
        env.storage().persistent().set(&DataKey::Project(project_id), &project);
    }

    pub fn submit_milestone(
        env: Env,
        project_id: u64,
        milestone_index: u32,
        deliverable_hash: String,
    ) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        
        let freelancer = project.freelancer.as_ref().expect("Freelancer not assigned yet");
        freelancer.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        assert!(deliverable_hash.len() > 0, "Deliverable hash cannot be empty");

        if project.sequential_milestones && milestone_index > 0 {
            let previous = project.milestones.get(milestone_index - 1).unwrap();
            assert!(
                previous.state == MilestoneState::Approved,
                "Previous milestone must be approved first"
            );
        }
        
        let mut milestone = project.milestones.get(milestone_index).unwrap();
        assert!(
            milestone.state == MilestoneState::Pending || milestone.state == MilestoneState::InRevision,
            "Milestone not in pending or in-revision state"
        );
        
        milestone.state = MilestoneState::Submitted;
        milestone.submitted_at = env.ledger().timestamp();
        milestone.deliverable_hash = Some(deliverable_hash);
        project.milestones.set(milestone_index, milestone);
        
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("milestone"), symbol_short!("submitted")),
            (project_id, milestone_index, env.ledger().timestamp()),
        );
    }

    pub fn request_revision(
        env: Env,
        project_id: u64,
        milestone_index: u32,
    ) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        
        let mut milestone = project.milestones.get(milestone_index).unwrap();
        assert!(milestone.state == MilestoneState::Submitted, "Milestone not submitted");
        assert!(milestone.revisions_remaining > 0, "No revisions remaining for milestone");
        
        milestone.revisions_remaining = milestone
            .revisions_remaining
            .checked_sub(1)
            .expect("Revisions underflow");
        milestone.state = MilestoneState::InRevision;
        milestone.submitted_at = 0; // Resets 7-day auto-release timelock
        project.milestones.set(milestone_index, milestone.clone());
        
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("milestone"), symbol_short!("revision")),
            (project_id, milestone_index, milestone.revisions_remaining),
        );
    }

    pub fn approve_milestone(env: Env, project_id: u64, milestone_index: u32, _platform: Option<Address>) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        
        project.client.require_auth();
        assert!(project.state == ProjectState::Active, "Project is not active");
        
        let mut milestone = project.milestones.get(milestone_index).unwrap();
        assert!(milestone.state == MilestoneState::Submitted, "Milestone not submitted");
        
        milestone.state = MilestoneState::Approved;
        project.milestones.set(milestone_index, milestone.clone());

        // Invariant guard: update remaining escrowed funds
        assert!(project.remaining_amount >= milestone.amount, "Insufficient escrow balance");
        project.remaining_amount = project.remaining_amount.checked_sub(milestone.amount).expect("Remaining balance underflow");

        // Release milestone funds to freelancer (pull-fallback if transfer fails)
        let freelancer = project.freelancer.as_ref().expect("Freelancer not assigned yet");
        push_or_escrow_payout(&env, &project.token, freelancer, milestone.amount);
        let mut total_out = milestone.amount;
        
        // Check if all completed
        let mut all_completed = true;
        for m in project.milestones.iter() {
            if m.state != MilestoneState::Approved {
                all_completed = false;
                break;
            }
        }
        if all_completed {
            project.state = ProjectState::Completed;

            // Distribute accrued yield if yield is enabled (pull-fallback on regulated asset freeze)
            if project.yield_enabled && project.accrued_yield > 0 {
                let (client_yield, platform_yield) = split_70_30(project.accrued_yield);

                if client_yield > 0 {
                    push_or_escrow_payout(&env, &project.token, &project.client, client_yield);
                }
                if platform_yield > 0 {
                    let platform_recipient = treasury_recipient(&env);
                    push_or_escrow_payout(&env, &project.token, &platform_recipient, platform_yield);
                }
                total_out = total_out
                    .checked_add(project.accrued_yield)
                    .expect("Total out overflow");
                project.accrued_yield = 0;
            }
        }

        sub_locked_liability(&env, &project.token, total_out);
        assert_token_solvency(&env, &project.token);

        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("milestone"), symbol_short!("approved")),
            (project_id, milestone_index),
        );
    }

    /// Atomically approves and settles up to `MAX_BATCH_APPROVALS` (20) submitted milestones
    /// across one or multiple projects owned by `client` in a single transaction.
    /// Coalesces storage reads/writes and payouts per project while emitting individual
    /// `("milestone", "approved")` events for indexer compatibility.
    pub fn batch_approve_milestones(
        env: Env,
        client: Address,
        approvals: Vec<(u64, u32)>,
    ) -> u32 {
        client.require_auth();

        let count = approvals.len();
        assert!(count > 0, "Batch approvals cannot be empty");
        assert!(
            count <= MAX_BATCH_APPROVALS,
            "Batch exceeds maximum of 20 approvals"
        );

        // Reject duplicate (project_id, milestone_index) pairs before mutating any state
        for i in 0..count {
            let item_i = approvals.get(i).unwrap();
            for j in (i + 1)..count {
                let item_j = approvals.get(j).unwrap();
                assert!(item_i != item_j, "Duplicate milestone in batch");
            }
        }

        // Collect unique project IDs in first-seen order to coalesce storage writes per project
        let mut unique_projects: Vec<u64> = Vec::new(&env);
        for item in approvals.iter() {
            let (pid, _) = item;
            let mut seen = false;
            for existing in unique_projects.iter() {
                if existing == pid {
                    seen = true;
                    break;
                }
            }
            if !seen {
                unique_projects.push_back(pid);
            }
        }

        for project_id in unique_projects.iter() {
            let mut project: Project = env
                .storage()
                .persistent()
                .get(&DataKey::Project(project_id))
                .expect("Project not found");

            assert!(project.client == client, "Caller is not the project client");
            assert!(project.state == ProjectState::Active, "Project is not active");

            let freelancer = project
                .freelancer
                .clone()
                .expect("Freelancer not assigned yet");

            let mut project_payout: i128 = 0;
            let mut approved_indices: Vec<u32> = Vec::new(&env);

            for item in approvals.iter() {
                let (pid, milestone_index) = item;
                if pid != project_id {
                    continue;
                }
                let mut milestone = project
                    .milestones
                    .get(milestone_index)
                    .expect("Invalid milestone index");
                assert!(
                    milestone.state == MilestoneState::Submitted,
                    "Milestone not submitted"
                );

                milestone.state = MilestoneState::Approved;
                project.milestones.set(milestone_index, milestone.clone());

                assert!(
                    project.remaining_amount >= milestone.amount,
                    "Insufficient escrow balance"
                );
                project.remaining_amount = project
                    .remaining_amount
                    .checked_sub(milestone.amount)
                    .expect("Remaining balance underflow");

                project_payout = project_payout
                    .checked_add(milestone.amount)
                    .expect("Batch payout overflow");
                approved_indices.push_back(milestone_index);
            }

            let token_client = token::Client::new(&env, &project.token);
            token_client.transfer(
                &env.current_contract_address(),
                &freelancer,
                &project_payout,
            );
            let mut total_out = project_payout;

            // Check if all milestones on this project are now approved and settle yield
            let mut all_completed = true;
            for m in project.milestones.iter() {
                if m.state != MilestoneState::Approved {
                    all_completed = false;
                    break;
                }
            }
            if all_completed {
                project.state = ProjectState::Completed;

                if project.yield_enabled && project.accrued_yield > 0 {
                    let (client_yield, platform_yield) = split_70_30(project.accrued_yield);

                    if client_yield > 0 {
                        token_client.transfer(
                            &env.current_contract_address(),
                            &project.client,
                            &client_yield,
                        );
                    }
                    if platform_yield > 0 {
                        let platform_recipient = treasury_recipient(&env);
                        token_client.transfer(
                            &env.current_contract_address(),
                            &platform_recipient,
                            &platform_yield,
                        );
                    }
                    total_out = total_out
                        .checked_add(project.accrued_yield)
                        .expect("Total out overflow");
                    project.accrued_yield = 0;
                }
            }

            sub_locked_liability(&env, &project.token, total_out);
            assert_token_solvency(&env, &project.token);

            // Single coalesced storage write per project
            env.storage()
                .persistent()
                .set(&DataKey::Project(project_id), &project);

            // Emit standard ("milestone", "approved") events for every item for indexer parity
            for milestone_index in approved_indices.iter() {
                env.events().publish(
                    (symbol_short!("milestone"), symbol_short!("approved")),
                    (project_id, milestone_index),
                );
            }
        }

        count
    }

    /// Automatically releases milestone escrow funds to the freelancer once the 7-day review timelock expires.
    /// Can be executed by the freelancer, a platform relayer, or any caller without requiring client authorization.
    pub fn auto_release_milestone(
        env: Env,
        project_id: u64,
        milestone_index: u32,
        _platform: Option<Address>,
    ) {
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        assert!(project.state == ProjectState::Active, "Project is not active");

        let mut milestone = project.milestones.get(milestone_index).unwrap();
        assert!(milestone.state == MilestoneState::Submitted, "Milestone not submitted");

        let now = env.ledger().timestamp();
        let auto_release_delay: u64 = 7 * 24 * 60 * 60; // 7 days in seconds (604,800s)
        let release_at = milestone
            .submitted_at
            .checked_add(auto_release_delay)
            .expect("Timestamp overflow");
        assert!(
            now >= release_at,
            "Timelock review period has not expired"
        );

        milestone.state = MilestoneState::Approved;
        project.milestones.set(milestone_index, milestone.clone());

        // Invariant guard: update remaining escrowed funds
        assert!(project.remaining_amount >= milestone.amount, "Insufficient escrow balance");
        project.remaining_amount = project.remaining_amount.checked_sub(milestone.amount).expect("Remaining balance underflow");

        // Release milestone funds to freelancer (pull-fallback if transfer fails)
        let freelancer = project.freelancer.as_ref().expect("Freelancer not assigned yet");
        push_or_escrow_payout(&env, &project.token, freelancer, milestone.amount);
        let mut total_out = milestone.amount;

        // Check if all milestones completed and handle final project settlement & yield
        let mut all_completed = true;
        for m in project.milestones.iter() {
            if m.state != MilestoneState::Approved {
                all_completed = false;
                break;
            }
        }
        if all_completed {
            project.state = ProjectState::Completed;

            if project.yield_enabled && project.accrued_yield > 0 {
                let (client_yield, platform_yield) = split_70_30(project.accrued_yield);

                if client_yield > 0 {
                    push_or_escrow_payout(&env, &project.token, &project.client, client_yield);
                }
                if platform_yield > 0 {
                    let platform_recipient = treasury_recipient(&env);
                    push_or_escrow_payout(&env, &project.token, &platform_recipient, platform_yield);
                }
                total_out = total_out
                    .checked_add(project.accrued_yield)
                    .expect("Total out overflow");
                project.accrued_yield = 0;
            }
        }

        sub_locked_liability(&env, &project.token, total_out);
        assert_token_solvency(&env, &project.token);

        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("milestone"), symbol_short!("auto_rel")),
            (project_id, milestone_index),
        );
    }

    pub fn raise_dispute(env: Env, caller: Address, project_id: u64) {
        caller.require_auth();
        let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        
        let is_client = caller == project.client;
        let is_freelancer = project.freelancer.as_ref().map_or(false, |f| *f == caller);
        assert!(is_client || is_freelancer, "Not authorized");
        assert!(project.state == ProjectState::Active, "Project is not active");
        
        project.state = ProjectState::Disputed;
        project.dispute_raised_at = env.ledger().timestamp();
        env.storage().persistent().set(&DataKey::Project(project_id), &project);

        env.events().publish(
            (symbol_short!("project"), symbol_short!("disputed")),
            (project_id, caller),
        );
    }

    pub fn resolve_dispute(
        env: Env,
        project_id: u64,
        client_amount: i128,
        freelancer_amount: i128,
        platform: Option<Address>,
    ) {
        let project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        
        if project.arbiters.len() > 1 {
            panic!("Multisig threshold enabled for project: use resolve_dispute_multisig or submit_dispute_ruling");
        }

        project.arbiter.require_auth();
        execute_dispute_settlement(
            &env,
            project_id,
            client_amount,
            freelancer_amount,
            platform,
        );
    }

    /// Multi-signature dispute resolution: requires authorization from 2 distinct approved arbiters
    pub fn resolve_dispute_multisig(
        env: Env,
        project_id: u64,
        arbiter1: Address,
        arbiter2: Address,
        client_amount: i128,
        freelancer_amount: i128,
        platform: Option<Address>,
    ) {
        assert!(arbiter1 != arbiter2, "Arbiters must be distinct");
        arbiter1.require_auth();
        arbiter2.require_auth();

        let project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        assert!(check_authorized_arbiter(&env, &project, &arbiter1), "Arbiter 1 is not authorized");
        assert!(check_authorized_arbiter(&env, &project, &arbiter2), "Arbiter 2 is not authorized");

        execute_dispute_settlement(
            &env,
            project_id,
            client_amount,
            freelancer_amount,
            platform,
        );
    }

    /// Asynchronous multi-arbiter voting: arbiters submit their vote on the settlement split.
    /// When 2 distinct arbiters vote for the exact same split, the dispute is automatically resolved.
    pub fn submit_dispute_ruling(
        env: Env,
        arbiter: Address,
        project_id: u64,
        client_amount: i128,
        freelancer_amount: i128,
        platform: Option<Address>,
    ) -> bool {
        arbiter.require_auth();

        let project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        assert!(project.state == ProjectState::Disputed, "Project is not disputed");
        assert!(check_authorized_arbiter(&env, &project, &arbiter), "Caller is not an authorized arbiter");

        let existing_proposal_opt: Option<DisputeRulingProposal> = env
            .storage()
            .persistent()
            .get(&DataKey::DisputeProposal(project_id));

        if let Some(mut proposal) = existing_proposal_opt {
            if proposal.client_amount == client_amount && proposal.freelancer_amount == freelancer_amount {
                for voter in proposal.votes.iter() {
                    assert!(voter != arbiter, "Arbiter has already voted on this ruling");
                }
                proposal.votes.push_back(arbiter);

                if proposal.votes.len() >= 2 {
                    execute_dispute_settlement(
                        &env,
                        project_id,
                        client_amount,
                        freelancer_amount,
                        platform,
                    );
                    return true;
                } else {
                    env.storage().persistent().set(&DataKey::DisputeProposal(project_id), &proposal);
                    return false;
                }
            } else {
                let mut votes = Vec::new(&env);
                votes.push_back(arbiter);
                let new_proposal = DisputeRulingProposal {
                    client_amount,
                    freelancer_amount,
                    votes,
                };
                env.storage().persistent().set(&DataKey::DisputeProposal(project_id), &new_proposal);
                return false;
            }
        } else {
            let mut votes = Vec::new(&env);
            votes.push_back(arbiter);
            let new_proposal = DisputeRulingProposal {
                client_amount,
                freelancer_amount,
                votes,
            };
            env.storage().persistent().set(&DataKey::DisputeProposal(project_id), &new_proposal);
            return false;
        }
    }

    pub fn get_dispute_proposal(env: Env, project_id: u64) -> Option<DisputeRulingProposal> {
        env.storage().persistent().get(&DataKey::DisputeProposal(project_id))
    }

    /// 14-day inactivity timeout: if arbiters fail to rule within 14 days of raise_dispute,
    /// allows any party (client, freelancer, or relayer) to resolve the dispute by safely refunding
    /// 50/50 or defaulting to a 100% client refund.
    pub fn resolve_dispute_timeout(
        env: Env,
        project_id: u64,
        split_50_50: bool,
        platform: Option<Address>,
    ) {
        let project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
        assert!(project.state == ProjectState::Disputed, "Project is not disputed");
        assert!(project.dispute_raised_at > 0, "Dispute timestamp not set");

        let now = env.ledger().timestamp();
        let timeout_delay: u64 = 14 * 24 * 60 * 60; // 14 days in seconds (1,209,600s)
        let timeout_at = project
            .dispute_raised_at
            .checked_add(timeout_delay)
            .expect("Timestamp overflow");
        assert!(
            now >= timeout_at,
            "14-day arbiter inactivity window has not elapsed"
        );

        let (client_amount, freelancer_amount) = if split_50_50 {
            let client_share = project.remaining_amount / 2;
            let freelancer_share = project
                .remaining_amount
                .checked_sub(client_share)
                .expect("Underflow");
            (client_share, freelancer_share)
        } else {
            (project.remaining_amount, 0)
        };

        execute_dispute_settlement(
            &env,
            project_id,
            client_amount,
            freelancer_amount,
            platform,
        );

        env.events().publish(
            (symbol_short!("dispute"), symbol_short!("timeout")),
            (project_id, client_amount, freelancer_amount),
        );
    }
}

fn check_authorized_arbiter(env: &Env, project: &Project, arbiter: &Address) -> bool {
    if project.arbiter == *arbiter {
        return true;
    }
    for a in project.arbiters.iter() {
        if a == *arbiter {
            return true;
        }
    }
    // The global pool is only a fallback for projects that explicitly opt in.
    if project.use_global_arbiter_pool {
        if let Some(approved) = env.storage().persistent().get::<DataKey, Vec<Address>>(&DataKey::ApprovedArbiters) {
            for a in approved.iter() {
                if a == *arbiter {
                    return true;
                }
            }
        }
    }
    false
}

fn treasury_recipient(env: &Env) -> Address {
    env.storage()
        .persistent()
        .get(&DataKey::Treasury)
        .or_else(|| env.storage().persistent().get(&DataKey::Admin))
        .expect("Treasury not configured")
}

fn execute_dispute_settlement(
    env: &Env,
    project_id: u64,
    client_amount: i128,
    freelancer_amount: i128,
    _platform: Option<Address>,
) {
    let mut project: Project = env.storage().persistent().get(&DataKey::Project(project_id)).unwrap();
    assert!(project.state == ProjectState::Disputed, "Project is not disputed");
    assert!(client_amount >= 0, "Client amount cannot be negative");
    assert!(freelancer_amount >= 0, "Freelancer amount cannot be negative");

    // Balance invariant check: prevent arbitrator from exceeding remaining escrowed funds or draining pool
    let total_resolution = client_amount.checked_add(freelancer_amount).expect("Resolution amount overflow");
    assert!(total_resolution <= project.remaining_amount, "Resolution exceeds escrowed balance");

    project.remaining_amount = project.remaining_amount.checked_sub(total_resolution).expect("Underflow");

    if client_amount > 0 {
        push_or_escrow_payout(env, &project.token, &project.client, client_amount);
    }
    if freelancer_amount > 0 {
        let freelancer = project.freelancer.as_ref().expect("Freelancer not assigned yet");
        push_or_escrow_payout(env, &project.token, freelancer, freelancer_amount);
    }

    let mut total_out = total_resolution;
    // If yield was enabled, distribute yield shares (70% client, 30% platform) upon dispute resolution
    if project.yield_enabled && project.accrued_yield > 0 {
        let (client_yield, platform_yield) = split_70_30(project.accrued_yield);

        if client_yield > 0 {
            push_or_escrow_payout(env, &project.token, &project.client, client_yield);
        }
        if platform_yield > 0 {
            let platform_recipient = treasury_recipient(env);
            push_or_escrow_payout(env, &project.token, &platform_recipient, platform_yield);
        }
        total_out = total_out
            .checked_add(project.accrued_yield)
            .expect("Total out overflow");
        project.accrued_yield = 0;
    }

    sub_locked_liability(env, &project.token, total_out);
    assert_token_solvency(env, &project.token);
    
    project.state = ProjectState::Completed;
    env.storage().persistent().set(&DataKey::Project(project_id), &project);

    // Remove any pending proposal
    env.storage().persistent().remove(&DataKey::DisputeProposal(project_id));

    env.events().publish(
        (symbol_short!("project"), symbol_short!("resolved")),
        (project_id, client_amount, freelancer_amount),
    );
}

/// Validates collaborative squad recipient shares:
/// - Must contain 1..=MAX_RECIPIENTS entries
/// - Each share_bps must be strictly positive
/// - No duplicate recipient addresses
/// - Shares must sum to exactly BPS_DENOMINATOR (10_000)
fn validate_recipients(recipients: &Vec<RecipientShare>) {
    let len = recipients.len();
    assert!(len > 0, "Recipients list cannot be empty");
    assert!(len <= MAX_RECIPIENTS, "Exceeds maximum recipient count");

    let mut total_bps: u32 = 0;
    for i in 0..len {
        let current = recipients.get(i).unwrap();
        assert!(current.share_bps > 0, "Recipient share must be positive");
        for j in (i + 1)..len {
            let other = recipients.get(j).unwrap();
            assert!(
                current.address != other.address,
                "Duplicate recipient address"
            );
        }
        total_bps = total_bps
            .checked_add(current.share_bps)
            .expect("Basis points sum overflow");
    }
    assert!(
        total_bps == BPS_DENOMINATOR,
        "Recipient shares must sum to 10000 bps"
    );
}

/// Computes an overflow-safe pro-rata share `floor(amount * share_bps / 10_000)` for any i128 >= 0.
pub(crate) fn mul_bps(amount: i128, share_bps: u32) -> i128 {
    assert!(amount >= 0, "Amount cannot be negative");
    let bps = share_bps as i128;
    let denom = BPS_DENOMINATOR as i128;
    let whole = (amount / denom).checked_mul(bps).expect("Split overflow");
    let rem = ((amount % denom).checked_mul(bps).expect("Split overflow")) / denom;
    whole.checked_add(rem).expect("Split overflow")
}

/// Atomically distributes `payout_amount` across collaborative squad recipients (if configured),
/// assigning any rounding remainder stroops deterministically to the lead recipient (`index 0`)
/// so `sum(transfers) == payout_amount`. Falls back to direct single-freelancer transfer otherwise.
fn distribute_freelancer_payout(
    env: &Env,
    project_id: u64,
    project: &Project,
    token_client: &token::Client,
    payout_amount: i128,
) {
    if payout_amount <= 0 {
        return;
    }

    let contract_addr = env.current_contract_address();
    if let Some(ref recipients) = project.recipients {
        let len = recipients.len();
        assert!(len > 0, "Recipients list cannot be empty");

        let mut non_lead_total: i128 = 0;
        let mut non_lead_shares: Vec<i128> = Vec::new(env);
        for i in 1..len {
            let r = recipients.get(i).unwrap();
            let share = mul_bps(payout_amount, r.share_bps);
            non_lead_total = non_lead_total
                .checked_add(share)
                .expect("Split total overflow");
            non_lead_shares.push_back(share);
        }

        // Deterministic remainder-stroop allocation to lead recipient (index 0)
        let lead = recipients.get(0).unwrap();
        let lead_share = payout_amount
            .checked_sub(non_lead_total)
            .expect("Split underflow");
        if lead_share > 0 {
            token_client.transfer(&contract_addr, &lead.address, &lead_share);
        }
        for i in 1..len {
            let r = recipients.get(i).unwrap();
            let share = non_lead_shares.get(i - 1).unwrap();
            if share > 0 {
                token_client.transfer(&contract_addr, &r.address, &share);
            }
        }

        env.events().publish(
            (symbol_short!("payout"), symbol_short!("split")),
            (project_id, payout_amount, len),
        );
    } else {
        let freelancer = project
            .freelancer
            .as_ref()
            .expect("Freelancer not assigned yet");
        token_client.transfer(&contract_addr, freelancer, &payout_amount);
    }
}

/// Computes an overflow-safe 70/30 integer split for any non-negative i128 amount up to i128::MAX.
pub(crate) fn split_70_30(amount: i128) -> (i128, i128) {
    assert!(amount >= 0, "Amount cannot be negative");
    let whole = (amount / 100).checked_mul(70).expect("Split overflow");
    let rem = ((amount % 100).checked_mul(70).expect("Split overflow")) / 100;
    let share_70 = whole.checked_add(rem).expect("Split overflow");
    let share_30 = amount.checked_sub(share_70).expect("Split underflow");
    (share_70, share_30)
}

fn get_locked_liability(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::LockedLiability(token.clone()))
        .unwrap_or(0)
}

fn add_locked_liability(env: &Env, token: &Address, amount: i128) {
    assert!(amount >= 0, "Liability addition cannot be negative");
    let current = get_locked_liability(env, token);
    let updated = current.checked_add(amount).expect("Locked liability overflow");
    env.storage()
        .persistent()
        .set(&DataKey::LockedLiability(token.clone()), &updated);
}

fn sub_locked_liability(env: &Env, token: &Address, amount: i128) {
    assert!(amount >= 0, "Liability subtraction cannot be negative");
    let current = get_locked_liability(env, token);
    let updated = current.checked_sub(amount).expect("Locked liability underflow");
    env.storage()
        .persistent()
        .set(&DataKey::LockedLiability(token.clone()), &updated);
}

fn get_claimable_payout(env: &Env, recipient: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::ClaimablePayout(recipient.clone(), token.clone()))
        .unwrap_or(0)
}

fn get_total_claimable(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::TotalClaimable(token.clone()))
        .unwrap_or(0)
}

fn add_total_claimable(env: &Env, token: &Address, amount: i128) {
    assert!(amount >= 0, "Claimable addition cannot be negative");
    let current = get_total_claimable(env, token);
    let updated = current
        .checked_add(amount)
        .expect("Total claimable overflow");
    env.storage()
        .persistent()
        .set(&DataKey::TotalClaimable(token.clone()), &updated);
}

fn sub_total_claimable(env: &Env, token: &Address, amount: i128) {
    assert!(amount >= 0, "Claimable subtraction cannot be negative");
    let current = get_total_claimable(env, token);
    let updated = current
        .checked_sub(amount)
        .expect("Total claimable underflow");
    env.storage()
        .persistent()
        .set(&DataKey::TotalClaimable(token.clone()), &updated);
}

fn credit_claimable_payout(env: &Env, recipient: &Address, token: &Address, amount: i128) {
    assert!(amount > 0, "Claimable payout must be positive");
    let key = DataKey::ClaimablePayout(recipient.clone(), token.clone());
    let current: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let updated = current
        .checked_add(amount)
        .expect("Claimable payout overflow");
    env.storage().persistent().set(&key, &updated);
    add_total_claimable(env, token, amount);
}

/// Attempts a direct push transfer via `try_transfer`. If the transfer fails (e.g. frozen account,
/// revoked SAC authorization, or missing trustline), isolates the amount in `DataKey::ClaimablePayout`
/// and emits `("payout", "escrowed")` so counterparty settlements are never blocked.
fn push_or_escrow_payout(env: &Env, token: &Address, recipient: &Address, amount: i128) -> bool {
    if amount <= 0 {
        return true;
    }
    let token_client = token::Client::new(env, token);
    let transfer_res = token_client.try_transfer(&env.current_contract_address(), recipient, &amount);
    if matches!(transfer_res, Ok(Ok(()))) {
        true
    } else {
        credit_claimable_payout(env, recipient, token, amount);
        env.events().publish(
            (symbol_short!("payout"), symbol_short!("escrowed")),
            (recipient.clone(), token.clone(), amount),
        );
        false
    }
}

fn assert_token_solvency(env: &Env, token: &Address) {
    let token_client = token::Client::new(env, token);
    let contract_balance = token_client.balance(&env.current_contract_address());
    let total_liability = get_locked_liability(env, token)
        .checked_add(get_total_claimable(env, token))
        .expect("Total liability overflow");
    assert!(
        contract_balance >= total_liability,
        "Contract token balance below total locked liability"
    );
}
