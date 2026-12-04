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
            routerCodeHash: address(router).codehash,
            factoryCodeHash: address(factory).codehash,
            oracleRequired: false,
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

    function test_rejectsRouterOrFactoryWithOtherCode() public {
        factory.createPool(usdc, weth, 500);
        DeployGuardedAdapter.Config memory c = _config(factory.initCodeHash());
        c.routerCodeHash = keccak256("pinned router");
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployGuardedAdapter.CodeHashMismatch.selector,
                address(router),
                address(router).codehash,
                c.routerCodeHash
            )
        );
        script.checkConfig(c);
        c = _config(factory.initCodeHash());
        c.factoryCodeHash = keccak256("pinned factory");
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployGuardedAdapter.CodeHashMismatch.selector,
                address(factory),
                address(factory).codehash,
                c.factoryCodeHash
            )
        );
        script.checkConfig(c);
    }

    function test_profile() public {
        // Mainnets always require the oracle; an explicit false there is refused.
        assertTrue(script.applyProfile(false, false, false));
        assertTrue(script.applyProfile(false, true, true));
        vm.expectRevert(DeployGuardedAdapter.OracleRequiredOnMainnet.selector);
        script.applyProfile(false, true, false);
        // Testnets default to the oracle-optional profile.
        assertFalse(script.applyProfile(true, false, false));
        assertTrue(script.applyProfile(true, true, true));
        assertFalse(script.applyProfile(true, true, false));
    }

    function test_baseSepoliaConfigFromChainsJson() public view {
        DeployGuardedAdapter.Config memory c = script.loadConfig(84_532);
        assertEq(c.router, 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4);
        assertEq(c.factory, 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24);
        assertEq(c.poolInitCodeHash, script.CANONICAL_POOL_INIT_CODE_HASH());
        assertEq(c.routerCodeHash, 0x60e9352f5af4eee63b41456f85bf80c63044e98123ad599d41d87f2d068de0be);
        assertEq(c.factoryCodeHash, 0x02ee6e36873eea6fbb674a23d53b735646f12dc84efa08eac17872fe2fad9d06);
        assertEq(c.weth, 0x4200000000000000000000000000000000000006);
        assertFalse(c.oracleRequired);
    }

    function test_baseMainnetIsProductionProfile() public view {
        DeployGuardedAdapter.Config memory c = script.loadConfig(8453);
        assertTrue(c.oracleRequired);
        assertEq(c.routerCodeHash, 0x38bd640f47df62b2fd5a6755a63f4976ad847dc9b946ae0d145d21d16bb124e4);
        assertEq(c.factoryCodeHash, 0x95707a4ac71f20181a63ef7d180e3c625be5d20fc8f6f980befa966bad568132);
    }
}
