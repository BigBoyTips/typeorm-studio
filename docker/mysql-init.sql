-- Runs once, when the volume is first created. `studio` (for tests) and its user come from MYSQL_*.
CREATE DATABASE simulation CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON simulation.* TO 'studio'@'%';
