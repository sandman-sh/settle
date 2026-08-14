// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {ContractRegistry} from "@flarenetwork/flare-periphery-contracts/coston2/ContractRegistry.sol";
import {IFdcVerification} from "@flarenetwork/flare-periphery-contracts/coston2/IFdcVerification.sol";
import {IPayment} from "@flarenetwork/flare-periphery-contracts/coston2/IPayment.sol";

contract XrpEscrow {
    enum Status { Open, Released, Refunded }

    struct Escrow {
        address creator;
        address beneficiary;
        uint256 flareAmount;
        uint256 xrpDrops;
        bytes32 destinationAddressHash;
        bytes32 paymentReference;
        uint64 deadline;
        Status status;
    }

    uint256 public nextEscrowId;
    mapping(uint256 => Escrow) public escrows;

    event EscrowCreated(uint256 indexed escrowId, address indexed creator, address indexed beneficiary, uint256 flareAmount, uint256 xrpDrops, uint64 deadline);
    event EscrowReleased(uint256 indexed escrowId, bytes32 indexed xrplTransactionId, uint256 flareAmount);
    event EscrowRefunded(uint256 indexed escrowId, uint256 flareAmount);

    error InvalidAmount();
    error InvalidDeadline();
    error InvalidStatus();
    error NotBeneficiary();
    error PaymentMismatch();
    error InvalidProof();

    function createEscrow(
        address beneficiary,
        uint256 xrpDrops,
        bytes32 destinationAddressHash,
        bytes32 paymentReference,
        uint64 deadline
    ) external payable returns (uint256 escrowId) {
        if (msg.value == 0 || xrpDrops == 0) revert InvalidAmount();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        escrowId = nextEscrowId++;
        escrows[escrowId] = Escrow({
            creator: msg.sender,
            beneficiary: beneficiary,
            flareAmount: msg.value,
            xrpDrops: xrpDrops,
            destinationAddressHash: destinationAddressHash,
            paymentReference: paymentReference,
            deadline: deadline,
            status: Status.Open
        });
        emit EscrowCreated(escrowId, msg.sender, beneficiary, msg.value, xrpDrops, deadline);
    }

    function releaseWithPaymentProof(uint256 escrowId, IPayment.Proof calldata proof) external {
        Escrow storage escrow = escrows[escrowId];
        if (escrow.status != Status.Open) revert InvalidStatus();
        if (msg.sender != escrow.beneficiary) revert NotBeneficiary();
        if (!ContractRegistry.getFdcVerification().verifyPayment(proof)) revert InvalidProof();

        IPayment.ResponseBody memory payment = proof.data.responseBody;
        if (payment.receivingAddressHash != escrow.destinationAddressHash) revert PaymentMismatch();
        if (payment.standardPaymentReference != escrow.paymentReference) revert PaymentMismatch();
        if (payment.receivedAmount < int256(escrow.xrpDrops)) revert PaymentMismatch();
        if (!payment.oneToOne) revert PaymentMismatch();
        if (payment.status != 0) revert PaymentMismatch();

        escrow.status = Status.Released;
        (bool sent,) = payable(escrow.beneficiary).call{value: escrow.flareAmount}("");
        if (!sent) revert InvalidAmount();
        emit EscrowReleased(escrowId, proof.data.requestBody.transactionId, escrow.flareAmount);
    }

    function refund(uint256 escrowId) external {
        Escrow storage escrow = escrows[escrowId];
        if (escrow.status != Status.Open) revert InvalidStatus();
        if (msg.sender != escrow.creator || block.timestamp <= escrow.deadline) revert InvalidDeadline();
        escrow.status = Status.Refunded;
        (bool sent,) = payable(escrow.creator).call{value: escrow.flareAmount}("");
        if (!sent) revert InvalidAmount();
        emit EscrowRefunded(escrowId, escrow.flareAmount);
    }
}
