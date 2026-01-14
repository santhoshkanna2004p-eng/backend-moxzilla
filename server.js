const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const mysql = require('mysql2/promise');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const fetch = require('node-fetch');

const app = express();
const PORT = 3000;

// ============================================
// Configuration
// ============================================

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('.'));

// Database configurations
const DB_CONFIG = {
    host: 'localhost',
    user: 'root',
    password: 'root',
    connectionLimit: 10
};

const DB_CONFIG_WITH_DB = {
    ...DB_CONFIG,
    database: 'moxzilla'
};

// File upload configuration
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = './uploads';
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueName = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${file.originalname}`;
        cb(null, uniqueName);
    }
});

const fileFilter = (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|webp|gif/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);

    if (mimetype && extname) {
        cb(null, true);
    } else {
        cb(new Error('Only image files (JPEG, PNG, WebP, GIF) are allowed'));
    }
};

const upload = multer({
    storage: storage,
    limits: { 
        fileSize: 5 * 1024 * 1024, // 5MB per file
        files: 10 // Maximum 10 files
    },
    fileFilter: fileFilter
});

// Database connection pool
let pool;

// ============================================
// Helper Functions
// ============================================

const sanitizeData = (data) => {
    const sanitized = {};
    for (const key in data) {
        sanitized[key] = data[key] === undefined ? null : data[key];
    }
    return sanitized;
};

const generateOrderNumber = () => {
    return `MOX-${Date.now()}-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;
};

const parseProductImages = (imagesString) => {
    if (!imagesString) return [];
    return imagesString.split(',').map(img => img.trim()).filter(img => img);
};

const formatProductImages = (imagesArray) => {
    if (!imagesArray || imagesArray.length === 0) return './assets/images/placeholder.jpg';
    return imagesArray.join(',');
};

// Get primary image for product (first image in list)
const getPrimaryImage = (imagesString) => {
    if (!imagesString) return './assets/images/placeholder.jpg';
    const images = parseProductImages(imagesString);
    return images.length > 0 ? images[0] : './assets/images/placeholder.jpg';
};

// ============================================
// Database Schema Management
// ============================================

const checkAndAddOrderNumberColumn = async () => {
    try {
        const connection = await pool.getConnection();
        
        // Check if orders table exists
        const [tables] = await connection.execute(
            "SHOW TABLES LIKE 'orders'"
        );
        
        if (tables.length === 0) {
            console.log('⚠️  orders table does not exist yet');
            connection.release();
            return;
        }
        
        // Check if order_number column exists
        const [columns] = await connection.execute('SHOW COLUMNS FROM orders');
        const hasOrderNumber = columns.some(col => col.Field === 'order_number');
        
        if (!hasOrderNumber) {
            console.log('⚠️  Adding order_number column to orders table...');
            
            try {
                // Add order_number column
                await connection.execute(`
                    ALTER TABLE orders 
                    ADD COLUMN order_number VARCHAR(100) DEFAULT '' AFTER id
                `);
                
                console.log('✓ Added order_number column to orders table');
                
                // Add unique constraint separately
                try {
                    await connection.execute(`
                        ALTER TABLE orders 
                        ADD UNIQUE INDEX idx_order_number_unique (order_number)
                    `);
                    console.log('✓ Added unique constraint to order_number');
                } catch (constraintError) {
                    console.log('⚠️  Could not add unique constraint (may already exist)');
                }
                
                // Generate order numbers for existing records
                const [existingOrders] = await connection.execute(
                    'SELECT id FROM orders WHERE order_number = "" OR order_number IS NULL'
                );
                
                console.log(`Found ${existingOrders.length} orders without order numbers`);
                
                for (const order of existingOrders) {
                    const orderNumber = generateOrderNumber();
                    try {
                        await connection.execute(
                            'UPDATE orders SET order_number = ? WHERE id = ?',
                            [orderNumber, order.id]
                        );
                    } catch (updateError) {
                        // If duplicate, generate a new one
                        const newOrderNumber = generateOrderNumber();
                        await connection.execute(
                            'UPDATE orders SET order_number = ? WHERE id = ?',
                            [newOrderNumber, order.id]
                        );
                    }
                }
                
                console.log(`✓ Generated order numbers for ${existingOrders.length} existing orders`);
            } catch (alterError) {
                console.error('Error adding order_number column:', alterError.message);
                // Try a different approach
                try {
                    await connection.execute(`
                        ALTER TABLE orders 
                        ADD COLUMN order_number VARCHAR(100) NULL DEFAULT NULL
                    `);
                    console.log('✓ Added order_number column (nullable)');
                } catch (fallbackError) {
                    console.error('Fallback also failed:', fallbackError.message);
                }
            }
        } else {
            console.log('✓ order_number column already exists');
        }
        
        connection.release();
    } catch (error) {
        console.error('Error checking/updating schema:', error.message);
    }
};

const createTables = async (connection) => {
    const tables = [
        // Products table
        `CREATE TABLE IF NOT EXISTS products (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            description TEXT,
            price DECIMAL(10,2) NOT NULL,
            compare_price DECIMAL(10,2),
            category VARCHAR(100) NOT NULL,
            images TEXT,
            compatible_bikes TEXT,
            colors TEXT,
            newly_launched BOOLEAN DEFAULT FALSE,
            featured BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_category (category),
            INDEX idx_featured (featured),
            INDEX idx_newly_launched (newly_launched)
        )`,

        // Bike models table
        `CREATE TABLE IF NOT EXISTS bike_models (
            id INT AUTO_INCREMENT PRIMARY KEY,
            brand VARCHAR(100) NOT NULL,
            name VARCHAR(255) NOT NULL,
            image VARCHAR(255),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_brand (brand)
        )`,

        // Categories table
        `CREATE TABLE IF NOT EXISTS categories (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL UNIQUE,
            slug VARCHAR(255) NOT NULL UNIQUE,
            description TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,

        // Offers table
        `CREATE TABLE IF NOT EXISTS offers (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            description TEXT,
            discount VARCHAR(100),
            image VARCHAR(255),
            active BOOLEAN DEFAULT TRUE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_active (active)
        )`,

        // Orders table - FIXED: Added order_number column with proper syntax
        `CREATE TABLE IF NOT EXISTS orders (
            id INT AUTO_INCREMENT PRIMARY KEY,
            order_number VARCHAR(100) DEFAULT '',
            customer_name VARCHAR(255),
            customer_email VARCHAR(255),
            customer_phone VARCHAR(50),
            total_amount DECIMAL(10,2),
            status ENUM('pending', 'confirmed', 'shipped', 'delivered', 'cancelled') DEFAULT 'pending',
            items TEXT,
            payment_method VARCHAR(100),
            payment_id VARCHAR(255),
            shipping_address TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_order_number (order_number),
            INDEX idx_status (status),
            INDEX idx_created_at (created_at DESC)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

        // After Sales Records table
        `CREATE TABLE IF NOT EXISTS after_sales_records (
            id INT AUTO_INCREMENT PRIMARY KEY,
            order_id VARCHAR(100) NOT NULL,
            product_details TEXT,
            customer_details TEXT,
            shipping_details TEXT,
            payment_details TEXT,
            shiprocket_order_id VARCHAR(255),
            shiprocket_shipment_id VARCHAR(255),
            shiprocket_status VARCHAR(100),
            shiprocket_awb VARCHAR(100),
            tracking_url VARCHAR(500),
            return_status ENUM('none', 'requested', 'approved', 'rejected', 'completed') DEFAULT 'none',
            return_reason TEXT,
            warranty_status ENUM('active', 'expired', 'claimed') DEFAULT 'active',
            warranty_expiry DATE,
            service_requests TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_order_id (order_id),
            INDEX idx_shiprocket_order_id (shiprocket_order_id),
            INDEX idx_return_status (return_status)
        )`,

        // Shiprocket API Configuration table
        `CREATE TABLE IF NOT EXISTS shiprocket_config (
            id INT AUTO_INCREMENT PRIMARY KEY,
            email VARCHAR(255) NOT NULL,
            password VARCHAR(255) NOT NULL,
            token TEXT,
            token_expiry DATETIME,
            webhook_url VARCHAR(500),
            is_active BOOLEAN DEFAULT TRUE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`,

        // About content table
        `CREATE TABLE IF NOT EXISTS about_content (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            content TEXT NOT NULL,
            section_type ENUM('story', 'mission', 'vision', 'values', 'team') NOT NULL,
            image VARCHAR(255),
            active BOOLEAN DEFAULT TRUE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`,

        // Contact information table
        `CREATE TABLE IF NOT EXISTS contact_info (
            id INT AUTO_INCREMENT PRIMARY KEY,
            company_name VARCHAR(255),
            email VARCHAR(255),
            phone VARCHAR(50),
            address TEXT,
            social_links TEXT,
            active BOOLEAN DEFAULT TRUE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`,

        // Contact Messages table
        `CREATE TABLE IF NOT EXISTS contact_messages (
            id INT AUTO_INCREMENT PRIMARY KEY,
            first_name VARCHAR(100) NOT NULL,
            last_name VARCHAR(100) NOT NULL,
            email VARCHAR(255) NOT NULL,
            phone VARCHAR(50),
            subject VARCHAR(255) NOT NULL,
            message TEXT NOT NULL,
            newsletter BOOLEAN DEFAULT FALSE,
            status ENUM('unread', 'read') DEFAULT 'unread',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_status (status),
            INDEX idx_created_at (created_at DESC)
        )`,

        // Product Images table
        `CREATE TABLE IF NOT EXISTS product_images (
            id INT AUTO_INCREMENT PRIMARY KEY,
            product_id INT NOT NULL,
            image_url VARCHAR(255) NOT NULL,
            is_primary BOOLEAN DEFAULT FALSE,
            display_order INT DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
            INDEX idx_product_id (product_id),
            INDEX idx_is_primary (is_primary)
        )`
    ];

    for (const [index, tableSQL] of tables.entries()) {
        try {
            await connection.execute(tableSQL);
            console.log(`✓ Table ${index + 1} created/checked`);
        } catch (error) {
            console.error(`Error creating table ${index + 1}:`, error.message);
        }
    }
};

const insertDefaultData = async (connection) => {
    try {
        // Default categories
        const [categoryRows] = await connection.execute('SELECT COUNT(*) as count FROM categories');
        if (categoryRows[0].count === 0) {
            const defaultCategories = [
                ['Bike Frames', 'bike-frames', 'High-performance bike frames'],
                ['Wheels & Tires', 'wheels-tires', 'Premium wheels and tires'],
                ['Drivetrain', 'drivetrain', 'Gears and transmission components'],
                ['Brakes', 'brakes', 'Braking systems and components'],
                ['Suspension', 'suspension', 'Suspension systems'],
                ['Accessories', 'accessories', 'Bike accessories and parts'],
                ['Lighting', 'lighting', 'Bike lights and lighting systems'],
                ['Tools', 'tools', 'Bike maintenance tools']
            ];

            for (const category of defaultCategories) {
                await connection.execute(
                    'INSERT INTO categories (name, slug, description) VALUES (?, ?, ?)',
                    category
                );
            }
            console.log('✓ Default categories inserted');
        }

        // Default bike models
        const [bikeRows] = await connection.execute('SELECT COUNT(*) as count FROM bike_models');
        if (bikeRows[0].count === 0) {
            const defaultBikes = [
                ['ducati', 'Panigale V4', './assets/images/placeholder.jpg'],
                ['ducati', 'Monster', './assets/images/placeholder.jpg'],
                ['yamaha', 'YZF-R1', './assets/images/placeholder.jpg'],
                ['yamaha', 'MT-09', './assets/images/placeholder.jpg'],
                ['honda', 'CBR1000RR-R', './assets/images/placeholder.jpg'],
                ['honda', 'CB650R', './assets/images/placeholder.jpg'],
                ['kawasaki', 'Ninja ZX-10R', './assets/images/placeholder.jpg'],
                ['kawasaki', 'Z900', './assets/images/placeholder.jpg'],
                ['bmw', 'S1000RR', './assets/images/placeholder.jpg'],
                ['bmw', 'R1250GS', './assets/images/placeholder.jpg'],
                ['harley', 'Sportster S', './assets/images/placeholder.jpg'],
                ['harley', 'Pan America', './assets/images/placeholder.jpg'],
                ['suzuki', 'GSX-R1000', './assets/images/placeholder.jpg'],
                ['suzuki', 'Hayabusa', './assets/images/placeholder.jpg'],
                ['triumph', 'Street Triple', './assets/images/placeholder.jpg'],
                ['triumph', 'Tiger 900', './assets/images/placeholder.jpg']
            ];

            for (const bike of defaultBikes) {
                await connection.execute(
                    'INSERT INTO bike_models (brand, name, image) VALUES (?, ?, ?)',
                    bike
                );
            }
            console.log('✓ Default bike models inserted');
        }

        // Default products
        const [productRows] = await connection.execute('SELECT COUNT(*) as count FROM products');
        if (productRows[0].count === 0) {
            const defaultProducts = [
                ['Carbon Fiber Bike Frame', 'Lightweight carbon fiber frame for professional racing', 899.99, 1099.99, 'bike-frames', './assets/images/placeholder.jpg,./assets/images/placeholder.jpg,./assets/images/placeholder.jpg', 'ducati,yamaha,honda', 'red,black', true, true],
                ['Racing Wheelset', 'High-performance racing wheels with carbon fiber construction', 349.99, 449.99, 'wheels-tires', './assets/images/placeholder.jpg,./assets/images/placeholder.jpg', 'all', 'black,silver', false, true],
                ['Premium Bike Chain', '11-speed, rust resistant chain for smooth shifting', 45.99, 59.99, 'drivetrain', './assets/images/placeholder.jpg,./assets/images/placeholder.jpg,./assets/images/placeholder.jpg', 'all', 'gold,silver', true, false],
                ['Disc Brake Set', 'Hydraulic disc brakes for superior stopping power', 129.99, 159.99, 'brakes', './assets/images/placeholder.jpg,./assets/images/placeholder.jpg', 'honda,kawasaki', 'red,black,blue', false, true],
                ['Suspension Fork', 'Adjustable suspension fork for all terrain types', 199.99, 249.99, 'suspension', './assets/images/placeholder.jpg', 'all', 'black,gray', false, false],
                ['LED Bike Light', 'Super bright LED light for night riding safety', 29.99, 39.99, 'lighting', './assets/images/placeholder.jpg,./assets/images/placeholder.jpg', 'all', 'white,black', true, false]
            ];

            for (const product of defaultProducts) {
                const [result] = await connection.execute(
                    'INSERT INTO products (name, description, price, compare_price, category, images, compatible_bikes, colors, newly_launched, featured) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    product
                );

                // Insert images into product_images table
                const productId = result.insertId;
                const images = product[5].split(',');
                for (let i = 0; i < images.length; i++) {
                    await connection.execute(
                        'INSERT INTO product_images (product_id, image_url, is_primary, display_order) VALUES (?, ?, ?, ?)',
                        [productId, images[i], i === 0 ? 1 : 0, i]
                    );
                }
            }
            console.log('✓ Default products inserted with images');
        }

        // Default offers
        const [offerRows] = await connection.execute('SELECT COUNT(*) as count FROM offers');
        if (offerRows[0].count === 0) {
            const defaultOffers = [
                ['Summer Sale', 'Get up to 50% off on all bike frames this summer', '50% OFF', './assets/images/placeholder.jpg', true],
                ['New Arrival Discount', '20% off on all newly launched products', '20% OFF', './assets/images/placeholder.jpg', true],
                ['Bundle Deal', 'Buy any frame and get wheels at 30% off', '30% OFF', './assets/images/placeholder.jpg', true]
            ];

            for (const offer of defaultOffers) {
                await connection.execute(
                    'INSERT INTO offers (title, description, discount, image, active) VALUES (?, ?, ?, ?, ?)',
                    offer
                );
            }
            console.log('✓ Default offers inserted');
        }

        // Default about content
        const [aboutRows] = await connection.execute('SELECT COUNT(*) as count FROM about_content');
        if (aboutRows[0].count === 0) {
            const defaultAbout = [
                ['Our Story', 'Founded in 2015, MOXZILLA emerged from a simple passion...', 'story', './assets/images/placeholder.jpg'],
                ['Our Mission', 'To empower cyclists worldwide with premium, reliable components...', 'mission', './assets/images/placeholder.jpg'],
                ['Our Vision', 'To become the world\'s most trusted brand for bicycle components...', 'vision', './assets/images/placeholder.jpg'],
                ['Quality First', 'Every component undergoes rigorous testing...', 'values', './assets/images/placeholder.jpg'],
                ['Alex Johnson', 'Professional cyclist turned entrepreneur...', 'team', './assets/images/placeholder.jpg']
            ];

            for (const content of defaultAbout) {
                await connection.execute(
                    'INSERT INTO about_content (title, content, section_type, image) VALUES (?, ?, ?, ?)',
                    content
                );
            }
            console.log('✓ Default about content inserted');
        }

        // Default contact info
        const [contactRows] = await connection.execute('SELECT COUNT(*) as count FROM contact_info');
        if (contactRows[0].count === 0) {
            await connection.execute(
                'INSERT INTO contact_info (company_name, email, phone, address, social_links) VALUES (?, ?, ?, ?, ?)',
                [
                    'MOXZILLA',
                    'support@moxzilla.com',
                    '+1 (555) 123-4567',
                    '123 Bike Street, Cycle City',
                    JSON.stringify({
                        facebook: '#',
                        twitter: '#',
                        instagram: '#',
                        youtube: '#'
                    })
                ]
            );
            console.log('✓ Default contact info inserted');
        }

        // Default Shiprocket config (empty - needs to be filled by admin)
        const [shiprocketRows] = await connection.execute('SELECT COUNT(*) as count FROM shiprocket_config');
        if (shiprocketRows[0].count === 0) {
            await connection.execute(
                'INSERT INTO shiprocket_config (email, password, webhook_url) VALUES (?, ?, ?)',
                ['', '', '']
            );
            console.log('✓ Empty Shiprocket configuration inserted');
        }

    } catch (error) {
        console.error('Error inserting default data:', error.message);
    }
};

const initializeDatabase = async () => {
    try {
        // Create database if it doesn't exist
        const tempConnection = await mysql.createConnection(DB_CONFIG);
        await tempConnection.execute('CREATE DATABASE IF NOT EXISTS moxzilla');
        await tempConnection.end();
        console.log('✓ Database created or already exists');

        // Create connection pool
        pool = mysql.createPool(DB_CONFIG_WITH_DB);
        const connection = await pool.getConnection();
        console.log('✓ Connected to MySQL database');

        // Create tables and insert default data
        await createTables(connection);
        await insertDefaultData(connection);

        connection.release();
        console.log('✓ Database initialized successfully');
    } catch (error) {
        console.error('✗ Database initialization error:', error.message);
        console.log('Attempting to continue with existing database...');
        
        try {
            pool = mysql.createPool(DB_CONFIG_WITH_DB);
            console.log('✓ Database pool created (using existing database)');
        } catch (poolError) {
            console.error('✗ Failed to create database pool:', poolError.message);
        }
    }
};

// ============================================
// Shiprocket Helper Functions
// ============================================

const getShiprocketToken = async () => {
    try {
        // Check if we have a valid token
        const [configRows] = await pool.execute(
            'SELECT token, token_expiry FROM shiprocket_config WHERE is_active = TRUE LIMIT 1'
        );
        
        if (configRows.length > 0) {
            const config = configRows[0];
            const now = new Date();
            const tokenExpiry = new Date(config.token_expiry);
            
            if (config.token && tokenExpiry > now) {
                return config.token;
            }
        }
        
        // Get new token
        const [authRows] = await pool.execute(
            'SELECT email, password FROM shiprocket_config WHERE is_active = TRUE LIMIT 1'
        );
        
        if (authRows.length === 0) {
            throw new Error('Shiprocket credentials not configured');
        }
        
        const auth = authRows[0];
        const response = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                email: auth.email,
                password: auth.password
            })
        });
        
        if (!response.ok) {
            throw new Error('Shiprocket authentication failed');
        }
        
        const result = await response.json();
        const token = result.token;
        const expiry = new Date();
        expiry.setHours(expiry.getHours() + 23); // Token valid for 24 hours
        
        // Save token to database
        await pool.execute(
            'UPDATE shiprocket_config SET token = ?, token_expiry = ? WHERE is_active = TRUE',
            [token, expiry]
        );
        
        return token;
    } catch (error) {
        console.error('Error getting Shiprocket token:', error);
        throw error;
    }
};

const createShiprocketOrder = async (order) => {
    try {
        const token = await getShiprocketToken();
        
        // Parse order data
        const items = order.items ? JSON.parse(order.items) : [];
        const shippingAddress = order.shipping_address ? JSON.parse(order.shipping_address) : {};
        
        // Prepare Shiprocket order payload
        const orderData = {
            order_id: order.order_number,
            order_date: new Date(order.created_at).toISOString(),
            pickup_location: 'Primary',
            billing_customer_name: order.customer_name,
            billing_last_name: '',
            billing_address: shippingAddress.address || 'Not specified',
            billing_address_2: '',
            billing_city: shippingAddress.city || 'Not specified',
            billing_pincode: shippingAddress.zip || '000000',
            billing_state: shippingAddress.state || 'Not specified',
            billing_country: shippingAddress.country || 'India',
            billing_email: order.customer_email,
            billing_phone: shippingAddress.phone || order.customer_phone || '0000000000',
            shipping_is_billing: true,
            shipping_customer_name: order.customer_name,
            shipping_last_name: '',
            shipping_address: shippingAddress.address || 'Not specified',
            shipping_address_2: '',
            shipping_city: shippingAddress.city || 'Not specified',
            shipping_pincode: shippingAddress.zip || '000000',
            shipping_state: shippingAddress.state || 'Not specified',
            shipping_country: shippingAddress.country || 'India',
            shipping_email: order.customer_email,
            shipping_phone: shippingAddress.phone || order.customer_phone || '0000000000',
            order_items: items.map((item, index) => ({
                name: item.name,
                sku: item.id || `PROD-${index + 1}`,
                units: item.quantity,
                selling_price: item.price,
                discount: 0,
                tax: 0,
                hsn: 87120000
            })),
            payment_method: 'Prepaid',
            shipping_charges: 0,
            giftwrap_charges: 0,
            transaction_charges: 0,
            total_discount: 0,
            sub_total: order.total_amount,
            length: 10,
            breadth: 10,
            height: 10,
            weight: 0.5
        };
        
        // Create order in Shiprocket
        const response = await fetch('https://apiv2.shiprocket.in/v1/external/orders/create/adhoc', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(orderData)
        });
        
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Shiprocket order creation failed: ${errorText}`);
        }
        
        const result = await response.json();
        
        // Generate AWB and get shipment ID
        const shipmentResponse = await fetch('https://apiv2.shiprocket.in/v1/external/courier/generate/awb', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                shipment_id: result.shipment_id
            })
        });
        
        const shipmentResult = await shipmentResponse.json();
        
        return {
            order_id: result.order_id,
            shipment_id: result.shipment_id,
            awb: shipmentResult.response.awb_code,
            tracking_url: shipmentResult.response.tracking_url || `https://shiprocket.co/tracking/${result.shipment_id}`
        };
        
    } catch (error) {
        console.error('Error creating Shiprocket order:', error);
        throw error;
    }
};

const getShiprocketTracking = async (orderId) => {
    try {
        const token = await getShiprocketToken();
        
        const response = await fetch(`https://apiv2.shiprocket.in/v1/external/orders/show/${orderId}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        
        if (!response.ok) {
            throw new Error('Failed to get tracking info');
        }
        
        const result = await response.json();
        return result;
    } catch (error) {
        console.error('Error getting Shiprocket tracking:', error);
        return null;
    }
};

const createAfterSalesRecord = async (order, shiprocketData) => {
    try {
        // Parse order data
        const items = order.items ? JSON.parse(order.items) : [];
        const shippingAddress = order.shipping_address ? JSON.parse(order.shipping_address) : {};
        
        // Create after sales record
        await pool.execute(
            `INSERT INTO after_sales_records (
                order_id, product_details, customer_details,
                shipping_details, payment_details,
                shiprocket_order_id, shiprocket_shipment_id,
                shiprocket_awb, tracking_url, shiprocket_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                order.order_number,
                JSON.stringify(items),
                JSON.stringify({
                    name: order.customer_name,
                    email: order.customer_email,
                    phone: shippingAddress.phone || order.customer_phone
                }),
                JSON.stringify(shippingAddress),
                JSON.stringify({
                    amount: order.total_amount,
                    method: 'Online',
                    status: 'completed'
                }),
                shiprocketData.order_id,
                shiprocketData.shipment_id,
                shiprocketData.awb,
                shiprocketData.tracking_url,
                'processed'
            ]
        );
        
    } catch (error) {
        console.error('Error creating after sales record:', error);
        throw error;
    }
};

// ============================================
// API Routes
// ============================================

// Health & Test Endpoints
app.get('/api/test', (req, res) => {
    res.json({
        message: 'API is working!',
        timestamp: new Date().toISOString(),
        status: 'online'
    });
});

app.get('/api/health', async (req, res) => {
    try {
        if (!pool) {
            return res.status(503).json({
                status: 'error',
                message: 'Database not connected'
            });
        }

        const connection = await pool.getConnection();
        await connection.execute('SELECT 1');
        connection.release();

        res.json({
            status: 'healthy',
            database: 'connected',
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: 'Database connection failed',
            error: error.message
        });
    }
});

// ============================================
// Products API
// ============================================

app.get('/api/products', async (req, res) => {
    try {
        const { search, category, brand, featured, newlyLaunched, minPrice, maxPrice, sort, limit } = req.query;
        let query = 'SELECT p.* FROM products p';
        const conditions = [];
        const params = [];

        if (search) {
            conditions.push('(p.name LIKE ? OR p.description LIKE ?)');
            params.push(`%${search}%`, `%${search}%`);
        }

        if (category && category !== 'all') {
            conditions.push('p.category = ?');
            params.push(category);
        }

        if (brand && brand !== 'all') {
            conditions.push('(p.compatible_bikes LIKE ? OR p.compatible_bikes = ?)');
            params.push(`%${brand}%`, 'all');
        }

        if (featured === 'true') {
            conditions.push('p.featured = TRUE');
        }

        if (newlyLaunched === 'true') {
            conditions.push('p.newly_launched = TRUE');
        }

        if (minPrice) {
            conditions.push('p.price >= ?');
            params.push(parseFloat(minPrice));
        }

        if (maxPrice) {
            conditions.push('p.price <= ?');
            params.push(parseFloat(maxPrice));
        }

        if (conditions.length > 0) {
            query += ' WHERE ' + conditions.join(' AND ');
        }

        // Sorting
        if (sort) {
            switch (sort) {
                case 'price-low':
                    query += ' ORDER BY p.price ASC';
                    break;
                case 'price-high':
                    query += ' ORDER BY p.price DESC';
                    break;
                case 'newest':
                    query += ' ORDER BY p.created_at DESC';
                    break;
                case 'name-asc':
                    query += ' ORDER BY p.name ASC';
                    break;
                case 'name-desc':
                    query += ' ORDER BY p.name DESC';
                    break;
                default:
                    query += ' ORDER BY p.created_at DESC';
            }
        } else {
            query += ' ORDER BY p.created_at DESC';
        }

        // Limiting
        if (limit && !isNaN(limit)) {
            query += ' LIMIT ?';
            params.push(parseInt(limit));
        }

        const [rows] = await pool.execute(query, params);
        
        // For main product listing, only return primary image
        const products = rows.map(product => ({
            ...product,
            // Return only the primary (first) image for listing pages
            primary_image: getPrimaryImage(product.images),
            // For product detail page, we'll still have all images in the images field
            images: product.images // Keep as is for backward compatibility
        }));
        
        res.json(products);
    } catch (error) {
        console.error('Error fetching products:', error);
        res.status(500).json({ error: 'Failed to fetch products' });
    }
});

// Get single product with all images
app.get('/api/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Get product details
        const [productRows] = await pool.execute(
            'SELECT * FROM products WHERE id = ?',
            [id]
        );

        if (productRows.length === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }

        // Get all product images from product_images table
        const [imageRows] = await pool.execute(
            'SELECT * FROM product_images WHERE product_id = ? ORDER BY is_primary DESC, display_order ASC',
            [id]
        );

        const product = productRows[0];
        
        // Get all image URLs
        let allImages = [];
        if (imageRows.length > 0) {
            allImages = imageRows.map(img => img.image_url);
        } else if (product.images) {
            // Fallback to images field if product_images table is empty
            allImages = parseProductImages(product.images);
        } else {
            allImages = ['./assets/images/placeholder.jpg'];
        }
        
        // Return product with both primary_image and all_images fields
        const primaryImage = allImages.length > 0 ? allImages[0] : './assets/images/placeholder.jpg';
        
        res.json({
            ...product,
            primary_image: primaryImage,
            all_images: allImages,
            images: primaryImage // For backward compatibility
        });
    } catch (error) {
        console.error('Error fetching product:', error);
        res.status(500).json({ error: 'Failed to fetch product' });
    }
});

// Get products by category
app.get('/api/products/category/:category', async (req, res) => {
    try {
        const { category } = req.params;
        const [rows] = await pool.execute(
            'SELECT * FROM products WHERE category = ? ORDER BY created_at DESC',
            [category]
        );
        
        // For category listing, only return primary image
        const products = rows.map(product => ({
            ...product,
            primary_image: getPrimaryImage(product.images)
        }));
        
        res.json(products);
    } catch (error) {
        console.error('Error fetching products by category:', error);
        res.status(500).json({ error: 'Failed to fetch products by category' });
    }
});

// Get products by brand
app.get('/api/products/brand/:brand', async (req, res) => {
    try {
        const { brand } = req.params;
        const [rows] = await pool.execute(
            'SELECT * FROM products WHERE (compatible_bikes LIKE ? OR compatible_bikes = ?) ORDER BY created_at DESC',
            [`%${brand}%`, 'all']
        );
        
        // For brand listing, only return primary image
        const products = rows.map(product => ({
            ...product,
            primary_image: getPrimaryImage(product.images)
        }));
        
        res.json(products);
    } catch (error) {
        console.error('Error fetching products by brand:', error);
        res.status(500).json({ error: 'Failed to fetch products by brand' });
    }
});

// Get featured products (for index page - returns only primary image)
app.get('/api/products/featured', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM products WHERE featured = TRUE ORDER BY created_at DESC LIMIT 8'
        );
        
        // For featured products on index page, only return primary image
        const products = rows.map(product => ({
            ...product,
            primary_image: getPrimaryImage(product.images)
        }));
        
        res.json(products);
    } catch (error) {
        console.error('Error fetching featured products:', error);
        res.status(500).json({ error: 'Failed to fetch featured products' });
    }
});

// Get newly launched products (for index page - returns only primary image)
app.get('/api/products/newly-launched', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM products WHERE newly_launched = TRUE ORDER BY created_at DESC'
        );
        
        // For newly launched products on index page, only return primary image
        const products = rows.map(product => ({
            ...product,
            primary_image: getPrimaryImage(product.images)
        }));
        
        res.json(products);
    } catch (error) {
        console.error('Error fetching newly launched products:', error);
        res.status(500).json({ error: 'Failed to fetch newly launched products' });
    }
});

// Search suggestions
app.get('/api/products/search/suggestions', async (req, res) => {
    try {
        const { q } = req.query;
        if (!q || q.length < 2) {
            return res.json([]);
        }

        const [rows] = await pool.execute(
            'SELECT id, name, price, images FROM products WHERE name LIKE ? LIMIT 10',
            [`%${q}%`]
        );

        const suggestions = rows.map(product => ({
            id: product.id,
            name: product.name,
            price: product.price,
            image: getPrimaryImage(product.images)
        }));

        res.json(suggestions);
    } catch (error) {
        console.error('Error fetching search suggestions:', error);
        res.status(500).json({ error: 'Failed to fetch search suggestions' });
    }
});

// Create product
app.post('/api/products', upload.array('images', 10), async (req, res) => {
    const connection = await pool.getConnection();
    try {
        const {
            name, description, price, compare_price,
            category, compatible_bikes, colors,
            newly_launched, featured
        } = req.body;

        // Validation
        if (!name || !price || !category) {
            // Clean up uploaded files
            if (req.files) {
                req.files.forEach(file => {
                    if (fs.existsSync(file.path)) {
                        fs.unlinkSync(file.path);
                    }
                });
            }
            return res.status(400).json({ error: 'Name, price, and category are required' });
        }

        // Handle images
        let imagePaths = [];
        if (req.files && req.files.length > 0) {
            imagePaths = req.files.map(file => `/uploads/${file.filename}`);
        } else {
            imagePaths = ['./assets/images/placeholder.jpg'];
        }

        const imagesString = imagePaths.join(',');

        await connection.beginTransaction();

        try {
            // Insert product
            const [productResult] = await connection.execute(
                `INSERT INTO products (
                    name, description, price, compare_price,
                    category, images, compatible_bikes, colors,
                    newly_launched, featured
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    name,
                    description || '',
                    parseFloat(price) || 0,
                    parseFloat(compare_price) || null,
                    category,
                    imagesString,
                    compatible_bikes || 'all',
                    colors || '',
                    newly_launched === 'true' || newly_launched === true,
                    featured === 'true' || featured === true
                ]
            );

            const productId = productResult.insertId;

            // Insert images into product_images table
            for (let i = 0; i < imagePaths.length; i++) {
                await connection.execute(
                    'INSERT INTO product_images (product_id, image_url, is_primary, display_order) VALUES (?, ?, ?, ?)',
                    [productId, imagePaths[i], i === 0 ? 1 : 0, i]
                );
            }

            await connection.commit();

            res.json({
                message: 'Product created successfully',
                id: productId,
                images: imagePaths,
                primary_image: imagePaths.length > 0 ? imagePaths[0] : './assets/images/placeholder.jpg'
            });
        } catch (error) {
            await connection.rollback();
            // Clean up uploaded files
            if (req.files) {
                req.files.forEach(file => {
                    if (fs.existsSync(file.path)) {
                        fs.unlinkSync(file.path);
                    }
                });
            }
            throw error;
        }
    } catch (error) {
        console.error('Error creating product:', error);
        res.status(500).json({ 
            error: 'Failed to create product',
            details: error.message 
        });
    } finally {
        connection.release();
    }
});

// Update product
app.put('/api/products/:id', upload.array('images', 10), async (req, res) => {
    const connection = await pool.getConnection();
    try {
        const { id } = req.params;
        const {
            name, description, price, compare_price,
            category, compatible_bikes, colors,
            newly_launched, featured
        } = req.body;

        // Check if product exists
        const [existing] = await connection.execute('SELECT * FROM products WHERE id = ?', [id]);
        if (existing.length === 0) {
            // Clean up uploaded files
            if (req.files) {
                req.files.forEach(file => {
                    if (fs.existsSync(file.path)) {
                        fs.unlinkSync(file.path);
                    }
                });
            }
            return res.status(404).json({ error: 'Product not found' });
        }

        // Get existing images
        const [existingImages] = await connection.execute(
            'SELECT image_url FROM product_images WHERE product_id = ?',
            [id]
        );

        let imagePaths = existingImages.map(img => img.image_url);
        
        // Add new images if uploaded
        if (req.files && req.files.length > 0) {
            const newImages = req.files.map(file => `/uploads/${file.filename}`);
            imagePaths = [...imagePaths, ...newImages];
        }

        // If no images, use placeholder
        if (imagePaths.length === 0) {
            imagePaths = ['./assets/images/placeholder.jpg'];
        }

        await connection.beginTransaction();

        try {
            // Update product
            const [result] = await connection.execute(
                `UPDATE products SET
                    name = ?, description = ?, price = ?, compare_price = ?,
                    category = ?, images = ?, compatible_bikes = ?, colors = ?,
                    newly_launched = ?, featured = ?
                WHERE id = ?`,
                [
                    name || existing[0].name,
                    description || existing[0].description,
                    parseFloat(price) || existing[0].price,
                    parseFloat(compare_price) || existing[0].compare_price,
                    category || existing[0].category,
                    imagePaths.join(','),
                    compatible_bikes || existing[0].compatible_bikes || 'all',
                    colors || existing[0].colors || '',
                    newly_launched === 'true' || newly_launched === true || existing[0].newly_launched,
                    featured === 'true' || featured === true || existing[0].featured,
                    id
                ]
            );

            // Update images table
            await connection.execute('DELETE FROM product_images WHERE product_id = ?', [id]);
            for (let i = 0; i < imagePaths.length; i++) {
                await connection.execute(
                    'INSERT INTO product_images (product_id, image_url, is_primary, display_order) VALUES (?, ?, ?, ?)',
                    [id, imagePaths[i], i === 0 ? 1 : 0, i]
                );
            }

            await connection.commit();

            res.json({
                message: 'Product updated successfully',
                images: imagePaths,
                primary_image: imagePaths.length > 0 ? imagePaths[0] : './assets/images/placeholder.jpg'
            });
        } catch (error) {
            await connection.rollback();
            // Clean up uploaded files
            if (req.files) {
                req.files.forEach(file => {
                    if (fs.existsSync(file.path)) {
                        fs.unlinkSync(file.path);
                    }
                });
            }
            throw error;
        }
    } catch (error) {
        console.error('Error updating product:', error);
        res.status(500).json({ 
            error: 'Failed to update product',
            details: error.message 
        });
    } finally {
        connection.release();
    }
});

// Delete product
app.delete('/api/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Check if product exists
        const [existing] = await pool.execute('SELECT * FROM products WHERE id = ?', [id]);
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }

        // Get images to delete
        const [imageRows] = await pool.execute(
            'SELECT image_url FROM product_images WHERE product_id = ?',
            [id]
        );

        // Delete product (cascade will delete images from product_images table)
        const [result] = await pool.execute('DELETE FROM products WHERE id = ?', [id]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }

        // Delete image files
        imageRows.forEach(row => {
            if (row.image_url && row.image_url.startsWith('/uploads/') && !row.image_url.includes('placeholder.jpg')) {
                const filePath = path.join(__dirname, row.image_url.substring(1));
                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                }
            }
        });

        res.json({ 
            message: 'Product deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting product:', error);
        res.status(500).json({ error: 'Failed to delete product' });
    }
});

// ============================================
// Categories API
// ============================================

app.get('/api/categories', async (req, res) => {
    try {
        const [rows] = await pool.execute(`
            SELECT c.*, COUNT(p.id) as product_count 
            FROM categories c 
            LEFT JOIN products p ON c.slug = p.category 
            GROUP BY c.id 
            ORDER BY c.name
        `);
        res.json(rows);
    } catch (error) {
        console.error('Error fetching categories:', error);
        res.status(500).json({ error: 'Failed to fetch categories' });
    }
});

app.get('/api/categories/:slug', async (req, res) => {
    try {
        const { slug } = req.params;
        const [rows] = await pool.execute(
            'SELECT * FROM categories WHERE slug = ?',
            [slug]
        );

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Category not found' });
        }

        res.json(rows[0]);
    } catch (error) {
        console.error('Error fetching category:', error);
        res.status(500).json({ error: 'Failed to fetch category' });
    }
});

app.post('/api/categories', async (req, res) => {
    try {
        const { name, description } = req.body;
        
        if (!name) {
            return res.status(400).json({ error: 'Category name is required' });
        }

        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

        // Check if category already exists
        const [existing] = await pool.execute(
            'SELECT id FROM categories WHERE slug = ?',
            [slug]
        );

        if (existing.length > 0) {
            return res.status(400).json({ error: 'Category already exists' });
        }

        const [result] = await pool.execute(
            'INSERT INTO categories (name, slug, description) VALUES (?, ?, ?)',
            [name, slug, description || null]
        );

        res.json({
            message: 'Category created successfully',
            id: result.insertId,
            category: { id: result.insertId, name, slug, description }
        });
    } catch (error) {
        console.error('Error creating category:', error);
        res.status(500).json({ error: 'Failed to create category' });
    }
});

app.put('/api/categories/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name, description } = req.body;

        if (!name) {
            return res.status(400).json({ error: 'Category name is required' });
        }

        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

        // Check if category exists
        const [existing] = await pool.execute(
            'SELECT id FROM categories WHERE id = ?',
            [id]
        );

        if (existing.length === 0) {
            return res.status(404).json({ error: 'Category not found' });
        }

        // Check if new slug conflicts
        const [conflict] = await pool.execute(
            'SELECT id FROM categories WHERE slug = ? AND id != ?',
            [slug, id]
        );

        if (conflict.length > 0) {
            return res.status(400).json({ error: 'Category with this name already exists' });
        }

        await pool.execute(
            'UPDATE categories SET name = ?, slug = ?, description = ? WHERE id = ?',
            [name, slug, description || null, id]
        );

        res.json({ message: 'Category updated successfully' });
    } catch (error) {
        console.error('Error updating category:', error);
        res.status(500).json({ error: 'Failed to update category' });
    }
});

app.delete('/api/categories/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // Check if category exists
        const [existing] = await pool.execute(
            'SELECT * FROM categories WHERE id = ?',
            [id]
        );

        if (existing.length === 0) {
            return res.status(404).json({ error: 'Category not found' });
        }

        // Check if category has products
        const [products] = await pool.execute(
            'SELECT COUNT(*) as count FROM products WHERE category = ?',
            [existing[0].slug]
        );

        if (products[0].count > 0) {
            return res.status(400).json({
                error: 'Cannot delete category with products',
                productCount: products[0].count
            });
        }

        await pool.execute('DELETE FROM categories WHERE id = ?', [id]);

        res.json({ message: 'Category deleted successfully' });
    } catch (error) {
        console.error('Error deleting category:', error);
        res.status(500).json({ error: 'Failed to delete category' });
    }
});

// ============================================
// Bike Models API
// ============================================

app.get('/api/bikes', async (req, res) => {
    try {
        const [rows] = await pool.execute(`
            SELECT bm.*, 
                   COUNT(p.id) as product_count 
            FROM bike_models bm 
            LEFT JOIN products p ON p.compatible_bikes LIKE CONCAT('%', bm.name, '%') 
            GROUP BY bm.id 
            ORDER BY bm.brand, bm.name
        `);
        
        const bikes = rows.map(bike => ({
            ...bike,
            image: bike.image || './assets/images/placeholder.jpg',
            product_count: bike.product_count || 0
        }));
        
        res.json(bikes);
    } catch (error) {
        console.error('Error fetching bikes:', error);
        res.status(500).json({ error: 'Failed to fetch bikes' });
    }
});

app.get('/api/bikes/brands', async (req, res) => {
    try {
        const [brandRows] = await pool.execute(`
            SELECT DISTINCT brand, 
                   COUNT(*) as model_count 
            FROM bike_models 
            GROUP BY brand 
            ORDER BY brand
        `);
        
        const brands = brandRows.map(row => ({
            slug: row.brand,
            name: row.brand.charAt(0).toUpperCase() + row.brand.slice(1),
            model_count: row.model_count || 0
        }));
        
        res.json(brands);
    } catch (error) {
        console.error('Error fetching bike brands:', error);
        res.status(500).json({ error: 'Failed to fetch bike brands' });
    }
});

app.get('/api/bikes/brand/:brand', async (req, res) => {
    try {
        const { brand } = req.params;
        const [rows] = await pool.execute(
            'SELECT * FROM bike_models WHERE brand = ? ORDER BY name',
            [brand]
        );
        
        const bikes = rows.map(bike => ({
            ...bike,
            image: bike.image || './assets/images/placeholder.jpg'
        }));
        
        res.json(bikes);
    } catch (error) {
        console.error(`Error fetching bike models for brand ${brand}:`, error);
        res.status(500).json({ error: 'Failed to fetch bike models' });
    }
});

app.post('/api/bikes', upload.single('image'), async (req, res) => {
    try {
        const { brand, name } = req.body;

        if (!brand || !name) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(400).json({ error: 'Brand and name are required' });
        }

        const imagePath = req.file ? `/uploads/${req.file.filename}` : './assets/images/placeholder.jpg';

        // Check if bike model already exists
        const [existing] = await pool.execute(
            'SELECT id FROM bike_models WHERE brand = ? AND name = ?',
            [brand, name]
        );

        if (existing.length > 0) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(400).json({ error: 'Bike model already exists' });
        }

        const [result] = await pool.execute(
            'INSERT INTO bike_models (brand, name, image) VALUES (?, ?, ?)',
            [brand, name, imagePath]
        );

        res.json({
            message: 'Bike model created successfully',
            id: result.insertId,
            bike: { id: result.insertId, brand, name, image: imagePath }
        });
    } catch (error) {
        console.error('Error creating bike model:', error);
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }
        res.status(500).json({ error: 'Failed to create bike model' });
    }
});

app.put('/api/bikes/:id', upload.single('image'), async (req, res) => {
    try {
        const { id } = req.params;
        const { brand, name } = req.body;

        const [existing] = await pool.execute('SELECT * FROM bike_models WHERE id = ?', [id]);
        if (existing.length === 0) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(404).json({ error: 'Bike model not found' });
        }

        let imagePath = existing[0].image;
        if (req.file) {
            // Delete old image
            if (imagePath && imagePath.startsWith('/uploads/') && !imagePath.includes('placeholder.jpg')) {
                const oldFilePath = path.join(__dirname, imagePath.substring(1));
                if (fs.existsSync(oldFilePath)) {
                    fs.unlinkSync(oldFilePath);
                }
            }
            imagePath = `/uploads/${req.file.filename}`;
        }

        await pool.execute(
            'UPDATE bike_models SET brand = ?, name = ?, image = ? WHERE id = ?',
            [brand, name, imagePath, id]
        );

        res.json({
            message: 'Bike model updated successfully',
            bike: { id, brand, name, image: imagePath }
        });
    } catch (error) {
        console.error('Error updating bike model:', error);
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }
        res.status(500).json({ error: 'Failed to update bike model' });
    }
});

app.delete('/api/bikes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const [existing] = await pool.execute('SELECT * FROM bike_models WHERE id = ?', [id]);
        
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Bike model not found' });
        }

        // Delete image file
        const imagePath = existing[0].image;
        if (imagePath && imagePath.startsWith('/uploads/') && !imagePath.includes('placeholder.jpg')) {
            const filePath = path.join(__dirname, imagePath.substring(1));
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        }

        await pool.execute('DELETE FROM bike_models WHERE id = ?', [id]);

        res.json({ message: 'Bike model deleted successfully' });
    } catch (error) {
        console.error('Error deleting bike model:', error);
        res.status(500).json({ error: 'Failed to delete bike model' });
    }
});

// ============================================
// Offers API
// ============================================

app.get('/api/offers', async (req, res) => {
    try {
        const { active } = req.query;
        let query = 'SELECT * FROM offers';
        const params = [];

        if (active !== undefined) {
            query += ' WHERE active = ?';
            params.push(active === 'true');
        }

        query += ' ORDER BY active DESC, created_at DESC';
        const [rows] = await pool.execute(query, params);
        res.json(rows);
    } catch (error) {
        console.error('Error fetching offers:', error);
        res.status(500).json({ error: 'Failed to fetch offers' });
    }
});

app.post('/api/offers', upload.single('image'), async (req, res) => {
    try {
        const { title, description, discount, active } = req.body;

        if (!title || !description) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(400).json({ error: 'Title and description are required' });
        }

        const imagePath = req.file ? `/uploads/${req.file.filename}` : './assets/images/placeholder.jpg';

        const [result] = await pool.execute(
            'INSERT INTO offers (title, description, discount, image, active) VALUES (?, ?, ?, ?, ?)',
            [
                title,
                description,
                discount || null,
                imagePath,
                active === 'true' || active === true
            ]
        );

        res.json({
            message: 'Offer created successfully',
            id: result.insertId,
            offer: {
                id: result.insertId,
                title,
                description,
                discount,
                image: imagePath,
                active: active === 'true' || active === true
            }
        });
    } catch (error) {
        console.error('Error creating offer:', error);
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }
        res.status(500).json({ error: 'Failed to create offer' });
    }
});

app.put('/api/offers/:id', upload.single('image'), async (req, res) => {
    try {
        const { id } = req.params;
        const { title, description, discount, active } = req.body;

        const [existing] = await pool.execute('SELECT * FROM offers WHERE id = ?', [id]);
        if (existing.length === 0) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(404).json({ error: 'Offer not found' });
        }

        let imagePath = existing[0].image;
        if (req.file) {
            // Delete old image
            if (imagePath && imagePath.startsWith('/uploads/') && !imagePath.includes('placeholder.jpg')) {
                const oldFilePath = path.join(__dirname, imagePath.substring(1));
                if (fs.existsSync(oldFilePath)) {
                    fs.unlinkSync(oldFilePath);
                }
            }
            imagePath = `/uploads/${req.file.filename}`;
        }

        await pool.execute(
            'UPDATE offers SET title = ?, description = ?, discount = ?, image = ?, active = ? WHERE id = ?',
            [
                title || existing[0].title,
                description || existing[0].description,
                discount || existing[0].discount,
                imagePath,
                active === 'true' || active === true || existing[0].active,
                id
            ]
        );

        res.json({
            message: 'Offer updated successfully',
            offer: {
                id,
                title: title || existing[0].title,
                description: description || existing[0].description,
                discount: discount || existing[0].discount,
                image: imagePath,
                active: active === 'true' || active === true || existing[0].active
            }
        });
    } catch (error) {
        console.error('Error updating offer:', error);
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }
        res.status(500).json({ error: 'Failed to update offer' });
    }
});

app.delete('/api/offers/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const [existing] = await pool.execute('SELECT * FROM offers WHERE id = ?', [id]);
        
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Offer not found' });
        }

        // Delete image file
        const imagePath = existing[0].image;
        if (imagePath && imagePath.startsWith('/uploads/') && !imagePath.includes('placeholder.jpg')) {
            const filePath = path.join(__dirname, imagePath.substring(1));
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        }

        await pool.execute('DELETE FROM offers WHERE id = ?', [id]);

        res.json({ message: 'Offer deleted successfully' });
    } catch (error) {
        console.error('Error deleting offer:', error);
        res.status(500).json({ error: 'Failed to delete offer' });
    }
});

// ============================================
// Orders API - SAFE VERSION (works without order_number column)
// ============================================

app.get('/api/orders', async (req, res) => {
    try {
        const { status, startDate, endDate, customerEmail } = req.query;
        let query = 'SELECT * FROM orders';
        const conditions = [];
        const params = [];

        if (status) {
            conditions.push('status = ?');
            params.push(status);
        }

        if (customerEmail) {
            conditions.push('customer_email LIKE ?');
            params.push(`%${customerEmail}%`);
        }

        if (startDate) {
            conditions.push('DATE(created_at) >= ?');
            params.push(startDate);
        }

        if (endDate) {
            conditions.push('DATE(created_at) <= ?');
            params.push(endDate);
        }

        if (conditions.length > 0) {
            query += ' WHERE ' + conditions.join(' AND ');
        }

        query += ' ORDER BY created_at DESC';
        const [rows] = await pool.execute(query, params);
        
        // Parse items JSON
        const orders = rows.map(order => ({
            ...order,
            items: order.items ? JSON.parse(order.items) : [],
            shipping_address: order.shipping_address ? JSON.parse(order.shipping_address) : {}
        }));
        
        res.json(orders);
    } catch (error) {
        console.error('Error fetching orders:', error);
        res.status(500).json({ error: 'Failed to fetch orders' });
    }
});

// ============================================
// Enhanced Orders API with Customer Info
// ============================================

// Get order with enhanced customer info
app.get('/api/orders/enhanced/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        
        // First check if we have order_number column
        let hasOrderNumberColumn = false;
        try {
            const [columns] = await pool.execute('SHOW COLUMNS FROM orders');
            hasOrderNumberColumn = columns.some(col => col.Field === 'order_number');
        } catch (error) {
            console.log('Error checking columns:', error.message);
        }
        
        let orderRows;
        if (hasOrderNumberColumn) {
            // Search by order_number or id
            [orderRows] = await pool.execute(
                'SELECT * FROM orders WHERE order_number = ? OR id = ?',
                [orderId, orderId]
            );
        } else {
            // Search only by id
            [orderRows] = await pool.execute(
                'SELECT * FROM orders WHERE id = ?',
                [orderId]
            );
        }
        
        if (orderRows.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        
        const order = orderRows[0];
        
        // Parse JSON fields
        try {
            order.items = order.items ? JSON.parse(order.items) : [];
        } catch (e) {
            order.items = [];
        }
        
        try {
            order.shipping_address = order.shipping_address ? JSON.parse(order.shipping_address) : {};
        } catch (e) {
            order.shipping_address = {};
        }
        
        // Try to get customer details from after sales records
        const [afterSalesRows] = await pool.execute(
            'SELECT customer_details FROM after_sales_records WHERE order_id = ?',
            [orderId]
        );
        
        if (afterSalesRows.length > 0 && afterSalesRows[0].customer_details) {
            try {
                order.customer_details = JSON.parse(afterSalesRows[0].customer_details);
            } catch (e) {
                // If parsing fails, use basic info
                order.customer_details = {
                    name: order.customer_name,
                    email: order.customer_email,
                    phone: order.customer_phone
                };
            }
        } else {
            // Create customer details from order info
            order.customer_details = {
                name: order.customer_name,
                email: order.customer_email,
                phone: order.customer_phone,
                address: order.shipping_address
            };
        }
        
        res.json(order);
    } catch (error) {
        console.error('Error fetching enhanced order:', error);
        res.status(500).json({ error: 'Failed to fetch order details' });
    }
});

// Search orders by customer email or name
app.get('/api/orders/search/customer', async (req, res) => {
    try {
        const { email, name } = req.query;
        let query = 'SELECT * FROM orders WHERE 1=1';
        const params = [];
        
        if (email) {
            query += ' AND customer_email LIKE ?';
            params.push(`%${email}%`);
        }
        
        if (name) {
            query += ' AND customer_name LIKE ?';
            params.push(`%${name}%`);
        }
        
        query += ' ORDER BY created_at DESC LIMIT 50';
        
        const [rows] = await pool.execute(query, params);
        
        // Parse items and shipping address
        const orders = rows.map(order => {
            try {
                order.items = order.items ? JSON.parse(order.items) : [];
            } catch (e) {
                order.items = [];
            }
            
            try {
                order.shipping_address = order.shipping_address ? JSON.parse(order.shipping_address) : {};
            } catch (e) {
                order.shipping_address = {};
            }
            
            return order;
        });
        
        res.json(orders);
    } catch (error) {
        console.error('Error searching orders:', error);
        res.status(500).json({ error: 'Failed to search orders' });
    }
});

// Get single order by ID or order number - SAFE VERSION
app.get('/api/orders/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        console.log('Fetching order for ID:', orderId);
        
        // First, check if orders table has order_number column
        let hasOrderNumberColumn = false;
        try {
            const [columns] = await pool.execute('SHOW COLUMNS FROM orders');
            hasOrderNumberColumn = columns.some(col => col.Field === 'order_number');
            console.log('Has order_number column?', hasOrderNumberColumn);
        } catch (error) {
            console.log('Error checking columns:', error.message);
        }
        
        let orders;
        if (hasOrderNumberColumn) {
            // Search by order_number or id
            [orders] = await pool.execute(
                'SELECT * FROM orders WHERE order_number = ? OR id = ?',
                [orderId, orderId]
            );
        } else {
            // Search only by id
            [orders] = await pool.execute(
                'SELECT * FROM orders WHERE id = ?',
                [orderId]
            );
        }
        
        if (orders.length === 0) {
            console.log('No order found with ID:', orderId);
            return res.status(404).json({ error: 'Order not found' });
        }
        
        const order = orders[0];
        console.log('Found order:', order.id);
        
        // Parse items
        try {
            order.items = order.items ? JSON.parse(order.items) : [];
        } catch (e) {
            order.items = [];
        }
        
        // Parse shipping address
        try {
            order.shipping_address = order.shipping_address ? JSON.parse(order.shipping_address) : {};
        } catch (e) {
            order.shipping_address = {};
        }
        
        res.json(order);
    } catch (error) {
        console.error('Error fetching order:', error);
        res.status(500).json({ 
            error: 'Failed to fetch order',
            details: error.message,
            suggestion: 'The orders table may be missing the order_number column. The server will attempt to add it automatically.'
        });
    }
});

app.post('/api/orders', async (req, res) => {
    try {
        const { 
            customer_name, 
            customer_email, 
            customer_phone, 
            total_amount, 
            items, 
            shipping_address,
            payment_method,
            payment_id
        } = req.body;

        if (!customer_name || !customer_email || !total_amount || !items) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const order_number = generateOrderNumber();

        const [result] = await pool.execute(
            `INSERT INTO orders (
                order_number, 
                customer_name, 
                customer_email, 
                customer_phone, 
                total_amount, 
                items, 
                shipping_address, 
                payment_method,
                payment_id,
                status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                order_number,
                customer_name,
                customer_email,
                customer_phone || '',
                parseFloat(total_amount) || 0,
                JSON.stringify(items || []),
                JSON.stringify(shipping_address || {}),
                payment_method || 'cod',
                payment_id || null,
                'pending'
            ]
        );

        res.json({
            message: 'Order created successfully',
            order_number: order_number,
            id: result.insertId
        });
    } catch (error) {
        console.error('Error creating order:', error);
        res.status(500).json({ error: 'Failed to create order' });
    }
});

app.put('/api/orders/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }

        const [existing] = await pool.execute('SELECT * FROM orders WHERE id = ?', [id]);
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }

        await pool.execute(
            'UPDATE orders SET status = ? WHERE id = ?',
            [status, id]
        );

        res.json({ 
            message: 'Order status updated successfully',
            status 
        });
    } catch (error) {
        console.error('Error updating order status:', error);
        res.status(500).json({ error: 'Failed to update order status' });
    }
});

// ============================================
// Order Shipping API
// ============================================

// Mark order as shipped
app.post('/api/orders/:orderId/ship', async (req, res) => {
    try {
        const { orderId } = req.params;
        
        // Check if we have order_number column
        let hasOrderNumberColumn = false;
        try {
            const [columns] = await pool.execute('SHOW COLUMNS FROM orders');
            hasOrderNumberColumn = columns.some(col => col.Field === 'order_number');
        } catch (error) {
            console.log('Error checking columns:', error.message);
        }
        
        let existing;
        if (hasOrderNumberColumn) {
            [existing] = await pool.execute('SELECT * FROM orders WHERE order_number = ? OR id = ?', [orderId, orderId]);
        } else {
            [existing] = await pool.execute('SELECT * FROM orders WHERE id = ?', [orderId]);
        }
        
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        
        // Update order status
        if (hasOrderNumberColumn) {
            await pool.execute(
                'UPDATE orders SET status = "shipped" WHERE order_number = ? OR id = ?',
                [orderId, orderId]
            );
        } else {
            await pool.execute(
                'UPDATE orders SET status = "shipped" WHERE id = ?',
                [orderId]
            );
        }
        
        // Create Shiprocket order if configured
        try {
            const shiprocketResult = await createShiprocketOrder(existing[0]);
            await createAfterSalesRecord(existing[0], shiprocketResult);
            
            res.json({
                message: 'Order shipped successfully',
                shiprocket_order_id: shiprocketResult.order_id,
                tracking_url: shiprocketResult.tracking_url
            });
        } catch (shiprocketError) {
            // If Shiprocket fails, just update status
            console.log('Shiprocket integration failed, but order marked as shipped:', shiprocketError);
            res.json({
                message: 'Order marked as shipped (Shiprocket integration failed)',
                shiprocket_order_id: null
            });
        }
    } catch (error) {
        console.error('Error shipping order:', error);
        res.status(500).json({ error: 'Failed to ship order' });
    }
});

// ============================================
// After Sales & Shiprocket API
// ============================================

// Accept order and create Shiprocket order
app.post('/api/orders/:id/accept', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Get order details
        const [orderRows] = await pool.execute(
            'SELECT * FROM orders WHERE id = ?',
            [id]
        );
        
        if (orderRows.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        
        const order = orderRows[0];
        
        // Update order status to confirmed
        await pool.execute(
            'UPDATE orders SET status = "confirmed" WHERE id = ?',
            [id]
        );
        
        // Create Shiprocket order
        const shiprocketResult = await createShiprocketOrder(order);
        
        // Create after sales record
        await createAfterSalesRecord(order, shiprocketResult);
        
        res.json({
            message: 'Order accepted and sent to Shiprocket',
            order_id: order.order_number || order.id,
            shiprocket_order_id: shiprocketResult.order_id,
            shiprocket_shipment_id: shiprocketResult.shipment_id,
            tracking_url: shiprocketResult.tracking_url
        });
        
    } catch (error) {
        console.error('Error accepting order:', error);
        res.status(500).json({ 
            error: 'Failed to accept order',
            details: error.message 
        });
    }
});

// Get after sales records
app.get('/api/after-sales', async (req, res) => {
    try {
        const { order_id, return_status } = req.query;
        let query = 'SELECT * FROM after_sales_records';
        const conditions = [];
        const params = [];
        
        if (order_id) {
            conditions.push('order_id = ?');
            params.push(order_id);
        }
        
        if (return_status) {
            conditions.push('return_status = ?');
            params.push(return_status);
        }
        
        if (conditions.length > 0) {
            query += ' WHERE ' + conditions.join(' AND ');
        }
        
        query += ' ORDER BY created_at DESC';
        
        const [rows] = await pool.execute(query, params);
        
        // Parse JSON fields
        const records = rows.map(record => ({
            ...record,
            product_details: record.product_details ? JSON.parse(record.product_details) : [],
            customer_details: record.customer_details ? JSON.parse(record.customer_details) : {},
            shipping_details: record.shipping_details ? JSON.parse(record.shipping_details) : {},
            payment_details: record.payment_details ? JSON.parse(record.payment_details) : {},
            service_requests: record.service_requests ? JSON.parse(record.service_requests) : []
        }));
        
        res.json(records);
    } catch (error) {
        console.error('Error fetching after sales records:', error);
        res.status(500).json({ error: 'Failed to fetch after sales records' });
    }
});

// Update after sales record
app.put('/api/after-sales/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            return_status, return_reason, warranty_status,
            warranty_expiry, service_requests 
        } = req.body;
        
        await pool.execute(
            `UPDATE after_sales_records SET 
                return_status = ?, 
                return_reason = ?,
                warranty_status = ?,
                warranty_expiry = ?,
                service_requests = ?
            WHERE id = ?`,
            [
                return_status || 'none',
                return_reason || null,
                warranty_status || 'active',
                warranty_expiry || null,
                service_requests ? JSON.stringify(service_requests) : '[]',
                id
            ]
        );
        
        res.json({ message: 'After sales record updated successfully' });
    } catch (error) {
        console.error('Error updating after sales record:', error);
        res.status(500).json({ error: 'Failed to update after sales record' });
    }
});

// Get Shiprocket tracking info
app.get('/api/shiprocket/tracking/:order_id', async (req, res) => {
    try {
        const { order_id } = req.params;
        
        const [rows] = await pool.execute(
            'SELECT shiprocket_order_id, shiprocket_awb, tracking_url FROM after_sales_records WHERE order_id = ?',
            [order_id]
        );
        
        if (rows.length === 0) {
            return res.status(404).json({ error: 'Tracking info not found' });
        }
        
        // Get tracking details from Shiprocket API
        const trackingInfo = await getShiprocketTracking(rows[0].shiprocket_order_id);
        
        res.json({
            ...rows[0],
            tracking_info: trackingInfo
        });
    } catch (error) {
        console.error('Error fetching tracking info:', error);
        res.status(500).json({ error: 'Failed to fetch tracking info' });
    }
});

// ============================================
// Shiprocket Configuration API
// ============================================

app.get('/api/shiprocket/config', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM shiprocket_config WHERE is_active = TRUE LIMIT 1'
        );
        
        if (rows.length > 0) {
            // Don't send password in response
            const config = { ...rows[0] };
            delete config.password;
            res.json(config);
        } else {
            res.json({});
        }
    } catch (error) {
        console.error('Error fetching Shiprocket config:', error);
        res.status(500).json({ error: 'Failed to fetch Shiprocket config' });
    }
});

app.post('/api/shiprocket/config', async (req, res) => {
    try {
        const { email, password, webhook_url, is_active } = req.body;
        
        // Validate required fields
        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required' });
        }
        
        // Check if config exists
        const [existing] = await pool.execute(
            'SELECT id FROM shiprocket_config LIMIT 1'
        );
        
        if (existing.length > 0) {
            // Update existing config
            await pool.execute(
                `UPDATE shiprocket_config SET 
                    email = ?, password = ?, webhook_url = ?, is_active = ?,
                    token = NULL, token_expiry = NULL 
                WHERE id = ?`,
                [email, password, webhook_url, is_active || true, existing[0].id]
            );
        } else {
            // Insert new config
            await pool.execute(
                'INSERT INTO shiprocket_config (email, password, webhook_url, is_active) VALUES (?, ?, ?, ?)',
                [email, password, webhook_url, is_active || true]
            );
        }
        
        res.json({ message: 'Shiprocket configuration saved successfully' });
    } catch (error) {
        console.error('Error saving Shiprocket config:', error);
        res.status(500).json({ error: 'Failed to save Shiprocket config' });
    }
});

app.get('/api/shiprocket/test-connection', async (req, res) => {
    try {
        const token = await getShiprocketToken();
        
        // Test the token by making a simple API call
        const response = await fetch('https://apiv2.shiprocket.in/v1/external/courier/serviceability/', {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        
        if (response.ok) {
            // Get token expiry from database
            const [rows] = await pool.execute(
                'SELECT token_expiry FROM shiprocket_config WHERE is_active = TRUE LIMIT 1'
            );
            
            res.json({
                message: 'Connection successful',
                token_valid: true,
                token_expiry: rows[0]?.token_expiry
            });
        } else {
            throw new Error('Token validation failed');
        }
    } catch (error) {
        console.error('Error testing Shiprocket connection:', error);
        res.status(500).json({ 
            error: 'Connection failed',
            details: error.message 
        });
    }
});

// ============================================
// Contact API
// ============================================

app.get('/api/contact', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM contact_info WHERE active = TRUE ORDER BY id DESC LIMIT 1'
        );

        if (rows.length > 0) {
            const contact = rows[0];
            try {
                contact.social_links = JSON.parse(contact.social_links || '{}');
            } catch (e) {
                contact.social_links = {};
            }
            res.json(contact);
        } else {
            res.json({});
        }
    } catch (error) {
        console.error('Error fetching contact info:', error);
        res.status(500).json({ error: 'Failed to fetch contact info' });
    }
});

app.post('/api/contact-messages', async (req, res) => {
    try {
        const {
            firstName,
            lastName,
            email,
            phone,
            subject,
            message,
            newsletter
        } = req.body;

        // Validation
        if (!firstName || !lastName || !email || !subject || !message) {
            return res.status(400).json({
                error: 'Missing required fields'
            });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Invalid email format' });
        }

        const [result] = await pool.execute(
            `INSERT INTO contact_messages (
                first_name, last_name, email, phone,
                subject, message, newsletter, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unread')`,
            [
                firstName,
                lastName,
                email,
                phone || null,
                subject,
                message,
                newsletter === true || newsletter === 'true'
            ]
        );

        res.json({
            message: 'Message submitted successfully',
            id: result.insertId,
            success: true
        });
    } catch (error) {
        console.error('Error submitting contact message:', error);
        res.status(500).json({ error: 'Failed to submit message' });
    }
});

app.get('/api/contact-messages', async (req, res) => {
    try {
        const { status } = req.query;
        let query = 'SELECT * FROM contact_messages';
        const params = [];

        if (status) {
            query += ' WHERE status = ?';
            params.push(status);
        }

        query += ' ORDER BY created_at DESC';
        const [rows] = await pool.execute(query, params);
        res.json(rows);
    } catch (error) {
        console.error('Error fetching contact messages:', error);
        res.status(500).json({ error: 'Failed to fetch contact messages' });
    }
});

app.put('/api/contact-messages/:id/read', async (req, res) => {
    try {
        const { id } = req.params;
        
        const [existing] = await pool.execute('SELECT * FROM contact_messages WHERE id = ?', [id]);
        if (existing.length === 0) {
            return res.status(404).json({ error: 'Message not found' });
        }

        await pool.execute(
            'UPDATE contact_messages SET status = "read" WHERE id = ?',
            [id]
        );

        res.json({ message: 'Message marked as read' });
    } catch (error) {
        console.error('Error marking message as read:', error);
        res.status(500).json({ error: 'Failed to update message status' });
    }
});

// ============================================
// About API
// ============================================

app.get('/api/about', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            `SELECT * FROM about_content 
             WHERE active = TRUE 
             ORDER BY FIELD(section_type, 'story', 'mission', 'vision', 'values', 'team'),
             created_at ASC`
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching about content:', error);
        res.status(500).json({ error: 'Failed to fetch about content' });
    }
});

// ============================================
// Dashboard API
// ============================================

// Dashboard API - CORRECTED VERSION
app.get('/api/dashboard/stats', async (req, res) => {
    try {
        console.log('Dashboard stats API called');
        
        // Execute all queries in parallel
        const [
            productResult,
            bikeResult,
            offerResult,
            orderResult,
            messageResult,
            revenueResult,
            categoryResult,
            salesResult
        ] = await Promise.all([
            pool.execute('SELECT COUNT(*) as count FROM products'),
            pool.execute('SELECT COUNT(*) as count FROM bike_models'),
            pool.execute('SELECT COUNT(*) as count FROM offers WHERE active = TRUE'),
            pool.execute('SELECT COUNT(*) as count FROM orders'),
            pool.execute('SELECT COUNT(*) as count FROM contact_messages WHERE status = "unread"'),
            pool.execute('SELECT SUM(total_amount) as revenue FROM orders WHERE status != "cancelled"'),
            pool.execute('SELECT COUNT(*) as count FROM categories'),
            pool.execute('SELECT COUNT(*) as count FROM sales_records')  // CHANGED from after_sales_records
        ]);

        // Extract the first row from each result
        const productCount = productResult[0][0]?.count || 0;
        const bikeCount = bikeResult[0][0]?.count || 0;
        const offerCount = offerResult[0][0]?.count || 0;
        const orderCount = orderResult[0][0]?.count || 0;
        const messageCount = messageResult[0][0]?.count || 0;
        const revenue = revenueResult[0][0]?.revenue || 0;
        const categoryCount = categoryResult[0][0]?.count || 0;
        const salesCount = salesResult[0][0]?.count || 0;

        console.log('Stats calculated:', {
            products: productCount,
            bikes: bikeCount,
            offers: offerCount,
            messages: messageCount
        });

        res.json({
            success: true,
            stats: {
                total_products: productCount,
                total_bikes: bikeCount,
                active_offers: offerCount,
                total_orders: orderCount,
                unread_messages: messageCount,
                total_revenue: revenue,
                total_categories: categoryCount,
                total_after_sales: salesCount
            }
        });

    } catch (error) {
        console.error('❌ Error fetching dashboard stats:', error.message);
        res.status(500).json({ 
            success: false, 
            error: 'Failed to fetch dashboard stats',
            message: error.message 
        });
    }
});


// ============================================
// File Serving & Routes
// ============================================

// Create necessary directories
const createDirectories = () => {
    const directories = ['./uploads', './assets/images', './assets'];
    directories.forEach(dir => {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
            console.log(`✓ Created directory: ${dir}`);
        }
    });

    // Create placeholder image if it doesn't exist
    const placeholderPath = './assets/images/placeholder.jpg';
    if (!fs.existsSync(placeholderPath)) {
        // Create a simple placeholder SVG
        const svgContent = `<?xml version="1.0" encoding="UTF-8"?>
<svg width="400" height="300" xmlns="http://www.w3.org/2000/svg">
  <rect width="400" height="300" fill="#f0f0f0"/>
  <text x="200" y="150" text-anchor="middle" fill="#999" font-family="Arial, sans-serif" font-size="16">
    No Image Available
  </text>
</svg>`;
        fs.writeFileSync(placeholderPath, svgContent);
        console.log('✓ Created placeholder image');
    }
};

// Serve uploaded files
app.use('/uploads', express.static('uploads'));
app.use('/assets', express.static('assets'));

// Main route
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Dynamic page routing
app.get('/:page', (req, res) => {
    const page = req.params.page;
    const filePath = path.join(__dirname, `${page}.html`);
    
    if (fs.existsSync(filePath)) {
        res.sendFile(filePath);
    } else {
        res.status(404).send('Page not found');
    }
});

// Serve HTML files
app.get('/*.html', (req, res) => {
    const filePath = path.join(__dirname, req.path);
    if (fs.existsSync(filePath)) {
        res.sendFile(filePath);
    } else {
        res.status(404).send('Page not found');
    }
});

// ============================================
// Error Handling Middleware
// ============================================

// Handle multer errors
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                error: 'File upload error',
                message: 'File size exceeds 5MB limit'
            });
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
            return res.status(400).json({
                error: 'File upload error',
                message: 'Maximum 10 files allowed'
            });
        }
        return res.status(400).json({
            error: 'File upload error',
            message: err.message
        });
    }
    
    if (err.message === 'Only image files (JPEG, PNG, WebP, GIF) are allowed') {
        return res.status(400).json({
            error: 'Invalid file type',
            message: 'Only image files (JPEG, PNG, WebP, GIF) are allowed'
        });
    }
    
    next(err);
});

// Handle 404 errors
app.use((req, res) => {
    res.status(404).json({ error: 'Route not found' });
});

// Handle server errors
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    
    res.status(500).json({
        error: 'Internal server error',
        message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong'
    });
});

// ============================================
// Debug Routes (Optional - remove in production)
// ============================================

// Route to check database schema
app.get('/api/debug/schema', async (req, res) => {
    try {
        const [tables] = await pool.execute('SHOW TABLES');
        const schema = {};
        
        for (const table of tables) {
            const tableName = table[Object.keys(table)[0]];
            const [columns] = await pool.execute(`SHOW COLUMNS FROM ${tableName}`);
            schema[tableName] = columns.map(col => ({
                field: col.Field,
                type: col.Type,
                null: col.Null,
                key: col.Key,
                default: col.Default,
                extra: col.Extra
            }));
        }
        
        res.json(schema);
    } catch (error) {
        console.error('Error getting schema:', error);
        res.status(500).json({ error: error.message });
    }
});

// Route to check sample order data
app.get('/api/debug/orders-sample', async (req, res) => {
    try {
        const [orders] = await pool.execute('SELECT * FROM orders LIMIT 1');
        if (orders.length > 0) {
            res.json({
                order: orders[0],
                columns: Object.keys(orders[0])
            });
        } else {
            res.json({ message: 'No orders found', columns: [] });
        }
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// Server Startup
// ============================================

const startServer = async () => {
    try {
        // Create directories
        createDirectories();
        
        // Initialize database
        await initializeDatabase();
        
        // Check and add order_number column if missing
        await checkAndAddOrderNumberColumn();
        
        // Start server
        app.listen(PORT, () => {
            console.log(`
            ============================================
            🚀 MOXZILLA Server Started Successfully!
            ============================================
            
            🌐 Server URL:    http://localhost:${PORT}
            📊 Admin Panel:   http://localhost:${PORT}/admin
            📊 Dashboard:     http://localhost:${PORT}/dashboard
            📧 Contact Form:  http://localhost:${PORT}/contact.html
            🛍️  Shop Page:    http://localhost:${PORT}/shop.html
            🚲 Bikes Page:    http://localhost:${PORT}/bikes.html
            🧪 API Test:      http://localhost:${PORT}/api/test
            ❤️  Health Check: http://localhost:${PORT}/api/health
            🔧 Schema Debug:  http://localhost:${PORT}/api/debug/schema
            📋 Orders Sample: http://localhost:${PORT}/api/debug/orders-sample
            
            ============================================
            📁 File Uploads: http://localhost:${PORT}/uploads/
            🖼️  Assets:       http://localhost:${PORT}/assets/
            
            📈 API Endpoints:
            • Products:       http://localhost:${PORT}/api/products
            • Featured:       http://localhost:${PORT}/api/products/featured
            • Categories:     http://localhost:${PORT}/api/categories
            • Bikes:          http://localhost:${PORT}/api/bikes
            • Brands:         http://localhost:${PORT}/api/bikes/brands
            • Orders:         http://localhost:${PORT}/api/orders
            • Single Order:   http://localhost:${PORT}/api/orders/{id}
            • Enhanced Order: http://localhost:${PORT}/api/orders/enhanced/{id}
            • Order Search:   http://localhost:${PORT}/api/orders/search/customer
            • Ship Order:     http://localhost:${PORT}/api/orders/{id}/ship
            • After Sales:    http://localhost:${PORT}/api/after-sales
            • Shiprocket:     http://localhost:${PORT}/api/shiprocket/config
            • Offers:         http://localhost:${PORT}/api/offers
            • About:          http://localhost:${PORT}/api/about
            • Contact:        http://localhost:${PORT}/api/contact
            • Dashboard:      http://localhost:${PORT}/api/dashboard/stats
            
            ============================================
            🚚 Shiprocket Integration:
            ✓ Order acceptance → Shiprocket
            ✓ AWB generation
            ✓ Tracking integration
            ✓ After sales records
            ✓ Returns & warranty management
            
            ============================================
            👤 Enhanced Customer Info:
            ✓ Customer details extraction
            ✓ Order search by email/name
            ✓ Comprehensive customer profiles
            ✓ Integrated with after-sales
            
            ============================================
            💡 Features:
            ✓ Multi-image upload support (up to 10 images)
            ✓ Image management with product_images table
            ✓ Advanced search & filtering
            ✓ Dashboard analytics
            ✓ Contact form with validation
            ✓ File upload validation
            ✓ Database transactions
            ✓ Error handling & logging
            ✓ Auto schema migration
            
            ============================================
            🔧 Database Status:
            ✓ Auto-detects missing columns
            ✓ Adds order_number column if missing
            ✓ Generates order numbers for existing orders
            ✓ Safe queries that work with or without order_number
            
            ============================================
            `);
        });
    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
};

// Handle graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n🔄 Shutting down server gracefully...');
    if (pool) {
        await pool.end();
        console.log('✓ Database pool closed');
    }
    console.log('👋 Server shutdown complete');
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('\n🔄 Received SIGTERM, shutting down...');
    if (pool) {
        await pool.end();
        console.log('✓ Database pool closed');
    }
    console.log('👋 Server shutdown complete');
    process.exit(0);
});

// Start the server
startServer();