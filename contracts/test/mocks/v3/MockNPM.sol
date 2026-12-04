// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {INonfungiblePositionManagerV3} from "../../../src/drivers/UniswapV3PositionDriver.sol";
import {MockV3Factory, MockV3Pool} from "./MockV3Pool.sol";

/// @notice Stand-in for the Uniswap v3 NonfungiblePositionManager with the same liquidity math and authorization
/// rules. It holds pool reserves itself. Tests fund it with both tokens so it can pay principal after a simulated
/// cross, and add fees with `accrueFees`.
contract MockNPM is ERC721 {
    struct Pos {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint128 owed0;
        uint128 owed1;
    }

    MockV3Factory public immutable factory;
    uint256 public nextId = 1;
    mapping(uint256 => Pos) public pos;

    constructor(MockV3Factory factory_) ERC721("Mock v3 positions", "MOCK-V3-POS") {
        factory = factory_;
    }

    modifier isAuthorized(uint256 tokenId) {
        require(_isAuthorized(_ownerOf(tokenId), msg.sender, tokenId), "Not approved");
        _;
    }

    function mint(INonfungiblePositionManagerV3.MintParams calldata p)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        require(block.timestamp <= p.deadline, "Transaction too old");
        MockV3Pool pool = MockV3Pool(factory.getPool(p.token0, p.token1, p.fee));
        require(address(pool) != address(0), "no pool");
        uint160 sqrtP = pool.sqrtPriceX96();
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(p.tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(p.tickUpper);
        liquidity = _liquidityForAmounts(sqrtP, sqrtA, sqrtB, p.amount0Desired, p.amount1Desired);
        require(liquidity > 0, "L");
        (amount0, amount1) = _amounts(pool.tick(), sqrtP, p.tickLower, p.tickUpper, liquidity, true);
        require(amount0 >= p.amount0Min && amount1 >= p.amount1Min, "Price slippage check");
        _pull(p.token0, amount0, "M0");
        _pull(p.token1, amount1, "M1");
        tokenId = nextId++;
        _mint(p.recipient, tokenId);
        pos[tokenId] = Pos(p.token0, p.token1, p.fee, p.tickLower, p.tickUpper, liquidity, 0, 0);
    }

    function decreaseLiquidity(INonfungiblePositionManagerV3.DecreaseLiquidityParams calldata p)
        external
        payable
        isAuthorized(p.tokenId)
        returns (uint256 amount0, uint256 amount1)
    {
        require(p.liquidity > 0);
        require(block.timestamp <= p.deadline, "Transaction too old");
        Pos storage q = pos[p.tokenId];
        require(q.liquidity >= p.liquidity);
        MockV3Pool pool = MockV3Pool(factory.getPool(q.token0, q.token1, q.fee));
        (amount0, amount1) = _amounts(pool.tick(), pool.sqrtPriceX96(), q.tickLower, q.tickUpper, p.liquidity, false);
        require(amount0 >= p.amount0Min && amount1 >= p.amount1Min, "Price slippage check");
        q.liquidity -= p.liquidity;
        q.owed0 += uint128(amount0);
        q.owed1 += uint128(amount1);
    }

    function collect(INonfungiblePositionManagerV3.CollectParams calldata p)
        external
        payable
        isAuthorized(p.tokenId)
        returns (uint256 amount0, uint256 amount1)
    {
        Pos storage q = pos[p.tokenId];
        amount0 = q.owed0 < p.amount0Max ? q.owed0 : p.amount0Max;
        amount1 = q.owed1 < p.amount1Max ? q.owed1 : p.amount1Max;
        q.owed0 -= uint128(amount0);
        q.owed1 -= uint128(amount1);
        address recipient = p.recipient == address(0) ? address(this) : p.recipient;
        if (amount0 > 0) IERC20(q.token0).transfer(recipient, amount0);
        if (amount1 > 0) IERC20(q.token1).transfer(recipient, amount1);
    }

    function burn(uint256 tokenId) external payable isAuthorized(tokenId) {
        Pos storage q = pos[tokenId];
        require(q.liquidity == 0 && q.owed0 == 0 && q.owed1 == 0, "Not cleared");
        delete pos[tokenId];
        _burn(tokenId);
    }

    function positions(uint256 tokenId)
        external
        view
        returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128)
    {
        Pos memory q = pos[tokenId];
        require(q.token0 != address(0), "Invalid token ID");
        return (0, address(0), q.token0, q.token1, q.fee, q.tickLower, q.tickUpper, q.liquidity, 0, 0, q.owed0, q.owed1);
    }

    /// @notice Like the real NPM: contract owners are checked through EIP-1271.
    function permit(address spender, uint256 tokenId, uint256, uint8 v, bytes32 r, bytes32 s) external payable {
        address owner = ownerOf(tokenId);
        bytes32 digest = keccak256(abi.encode(spender, tokenId));
        if (owner.code.length > 0) {
            require(
                IERC1271(owner).isValidSignature(digest, abi.encodePacked(r, s, v))
                    == IERC1271.isValidSignature.selector,
                "Unauthorized"
            );
        } else {
            require(ECDSA.recover(digest, v, r, s) == owner, "Unauthorized");
        }
        _approve(spender, tokenId, owner);
    }

    /// @notice Test hook: credits uncollected fees. The tokens must already be in this contract.
    function accrueFees(uint256 tokenId, uint128 fees0, uint128 fees1) external {
        pos[tokenId].owed0 += fees0;
        pos[tokenId].owed1 += fees1;
    }

    function _pull(address token, uint256 amount, string memory err) private {
        if (amount == 0) return;
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        require(IERC20(token).balanceOf(address(this)) >= before + amount, err);
    }

    function _amounts(int24 tick, uint160 sqrtP, int24 lower, int24 upper, uint128 liquidity, bool roundUp)
        private
        pure
        returns (uint256 amount0, uint256 amount1)
    {
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(lower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(upper);
        if (tick < lower) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, liquidity, roundUp);
        } else if (tick < upper) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtP, sqrtB, liquidity, roundUp);
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtP, liquidity, roundUp);
        } else {
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, liquidity, roundUp);
        }
    }

    function _liquidityForAmounts(uint160 sqrtP, uint160 sqrtA, uint160 sqrtB, uint256 amount0, uint256 amount1)
        private
        pure
        returns (uint128)
    {
        if (sqrtP <= sqrtA) return _l0(sqrtA, sqrtB, amount0);
        if (sqrtP < sqrtB) {
            uint128 l0 = _l0(sqrtP, sqrtB, amount0);
            uint128 l1 = _l1(sqrtA, sqrtP, amount1);
            return l0 < l1 ? l0 : l1;
        }
        return _l1(sqrtA, sqrtB, amount1);
    }

    function _l0(uint160 sqrtA, uint160 sqrtB, uint256 amount0) private pure returns (uint128) {
        uint256 intermediate = FullMath.mulDiv(sqrtA, sqrtB, 1 << 96);
        return uint128(FullMath.mulDiv(amount0, intermediate, sqrtB - sqrtA));
    }

    function _l1(uint160 sqrtA, uint160 sqrtB, uint256 amount1) private pure returns (uint128) {
        return uint128(FullMath.mulDiv(amount1, 1 << 96, sqrtB - sqrtA));
    }
}
