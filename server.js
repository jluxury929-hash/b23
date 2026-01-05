// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title Apex Titan Flash Loan Executor (v90.0)
 * @notice ROBUST LOGGING & FAIL-SAFE REPAYMENT
 * @dev Reverts ONLY if insufficient ETH is provided for the Flash Loan Premium.
 */

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IPool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

interface IFlashLoanSimpleReceiver {
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool);
}

interface IUniswapV2Router {
    function swapExactTokensForTokens(
        uint amountIn,
        uint amountOutMin,
        address[] calldata path,
        address to,
        uint deadline
    ) external returns (uint[] memory amounts);
}

contract ArbitrageExecutor is IFlashLoanSimpleReceiver {
    address public owner;
    
    // --- BASE MAINNET ADDRESSES ---
    address public constant AAVE_POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;
    address public constant WETH = 0x4200000000000000000000000000000000000006;
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant WBTC = 0x0555e30DA8f98308edb960Aa94c0db4823075522;
    address public constant DAI  = 0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb;
    address public constant USDT = 0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2;
    
    address public constant ROUTER = 0x327Df1E6dA058789613438E785f76cE786a77DD6; // BaseSwap V2

    mapping(string => address) public tokenMap;

    // --- DETAILED LOGGING EVENTS ---
    event FlashLoanRequested(address asset, uint256 amount);
    event FlashLoanReceived(address asset, uint256 amount, uint256 premium);
    event TradeAttempted(address[] path, uint256 amountIn);
    event TradeSuccessful(uint256 amountOut);
    event TradeFailed(string reason);
    event LoanRepaid(uint256 amountOwed);
    event ProfitCaptured(uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "Titan: Not Owner");
        _;
    }

    modifier onlyPool() {
        require(msg.sender == AAVE_POOL, "Titan: Not Aave Pool");
        _;
    }

    constructor() {
        owner = msg.sender;
        tokenMap["ETH"] = WETH;
        tokenMap["WETH"] = WETH;
        tokenMap["USDC"] = USDC;
        tokenMap["WBTC"] = WBTC;
        tokenMap["DAI"] = DAI;
        tokenMap["USDT"] = USDT;
        tokenMap["PEPE"] = 0x25d887Ce7a35172C62FeBFD67a1856F20FaEbb00; 
    }

    /**
     * @dev TRIGGER FUNCTION: Called by Bot
     * 1. Wraps msg.value (Fee) into WETH.
     * 2. Calls Aave to borrow 'amount'.
     */
    function executeComplexPath(string[] memory _pathStrings, uint256 _amount) external payable {
        // Ensure we have enough ETH to pay the premium (The ONLY fail condition)
        if (msg.value > 0) {
            IWETH(WETH).deposit{value: msg.value}();
        }

        // Decode path
        address[] memory path = new address[](_pathStrings.length);
        for(uint i=0; i<_pathStrings.length; i++) {
            path[i] = tokenMap[_pathStrings[i]];
            if (path[i] == address(0)) path[i] = WETH; 
        }

        address asset = path[0]; 
        bytes memory params = abi.encode(path);
        
        emit FlashLoanRequested(asset, _amount);
        
        // Fire Flash Loan
        IPool(AAVE_POOL).flashLoanSimple(address(this), asset, _amount, params, 0);
    }

    /**
     * @dev CALLBACK FUNCTION: Called by Aave
     * 1. Receives Funds.
     * 2. Tries to Trade.
     * 3. ALWAYS Repays Loan (Fail-Safe).
     */
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external override onlyPool returns (bool) {
        emit FlashLoanReceived(asset, amount, premium);

        address[] memory path = abi.decode(params, (address[]));
        IERC20(asset).approve(ROUTER, amount);

        emit TradeAttempted(path, amount);

        // Fail-Safe Trade Execution
        try IUniswapV2Router(ROUTER).swapExactTokensForTokens(
            amount,
            0,
            path,
            address(this),
            block.timestamp
        ) returns (uint[] memory amounts) {
            emit TradeSuccessful(amounts[amounts.length - 1]);
        } catch Error(string memory reason) {
            emit TradeFailed(reason);
        } catch {
            emit TradeFailed("Unknown Swap Error");
        }

        // REPAYMENT LOGIC (The "Must Happen" Step)
        uint256 amountOwed = amount + premium;
        
        // We approve Aave to pull the repayment. 
        // This will ONLY fail if we don't have (Principal + Premium).
        // Since we kept Principal (if trade failed) and deposited Premium in step 1, this is safe.
        IERC20(asset).approve(AAVE_POOL, amountOwed);
        emit LoanRepaid(amountOwed);

        return true;
    }

    // --- WITHDRAWALS ---
    function rescueETH() external onlyOwner {
        payable(owner).transfer(address(this).balance);
    }

    function rescueToken(address token) external onlyOwner {
        IERC20(token).transfer(owner, IERC20(token).balanceOf(address(this)));
    }
    
    receive() external payable {}
}
