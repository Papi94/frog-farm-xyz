// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployGuardedAdapter} from "../script/DeployGuardedAdapter.s.sol";
import {MockV3Factory} from "./mocks/MockUniswapV3.sol";
import {MockSwapRouter02} from "./mocks/MockUniswapV3.sol";

/// @notice Offline checks of the guarded adapter deploy script's pre-deploy verification.
contract DeployGuardedAdapterTest is Test {
    DeployGuardedAdapter internal script;
    MockV3Factory internal factory;
    MockSwapRouter02 internal router;
    address internal usdc = makeAddr("usdc");
    address internal weth = makeAddr("weth");

    function setUp() public {
        script = new DeployGuardedAdapter();
        factory = new MockV3Factory();
        router = new MockSwapRouter02(address(factory));
    }

    function _config(bytes32 hash) internal view returns (DeployGuardedAdapter.Config memory) {
        return DeployGuardedAdapter.Config({
            chainKey: "test",
            router: address(router),
            factory: address(factory),
            poolInitCodeHash: hash,
            usdc: usdc,
            weth: weth
        });
    }

    function test_verifiesHashAgainstFactoryPools() public {
        factory.createPool(usdc, weth, 500);
        factory.createPool(usdc, weth, 3000);
        assertEq(script.checkConfig(_config(factory.initCodeHash())), 2);
    }

    function test_rejectsWrongHash() public {
        address pool = address(factory.createPool(usdc, weth, 500));
        bytes32 wrong = script.CANONICAL_POOL_INIT_CODE_HASH();
        address computed = script.computePool(address(factory), wrong, usdc, weth, 500);
        vm.expectRevert(abi.encodeWithSelector(DeployGuardedAdapter.InitCodeHashMismatch.selector, pool, computed));
        script.checkConfig(_config(wrong));
    }

    function test_rejectsWithoutPoolToVerify() public {
        DeployGuardedAdapter.Config memory c = _config(factory.initCodeHash());
        vm.expectRevert(DeployGuardedAdapter.NoPoolToVerifyHash.selector);
        script.checkConfig(c);
    }

    function test_rejectsRouterOfAnotherFactory() public {
        factory.createPool(usdc, weth, 500);
        DeployGuardedAdapter.Config memory c = _config(factory.initCodeHash());
        MockV3Factory other = new MockV3Factory();
        c.factory = address(other);
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployGuardedAdapter.RouterFactoryMismatch.selector, address(factory), address(other)
            )
        );
        script.checkConfig(c);
    }

    function test_baseSepoliaConfigFromChainsJson() public view {
        DeployGuardedAdapter.Config memory c = script.loadConfig(84_532);
        assertEq(c.router, 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4);
        assertEq(c.factory, 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24);
        assertEq(c.poolInitCodeHash, script.CANONICAL_POOL_INIT_CODE_HASH());
        assertEq(c.weth, 0x4200000000000000000000000000000000000006);
    }
}
